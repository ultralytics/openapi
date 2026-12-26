// Ultralytics 🚀 AGPL-3.0 License - https://ultralytics.com/license

import { rm } from "node:fs/promises";
import type { OpenApiConfig } from "../config";
import type { ApiOperation, JsonSchema, MediaType, OpenApiDocument, SdkArgument } from "../openapi";
import {
  allocateSdkIdentifiers,
  expandServerUrl,
  getAuthentication,
  getOperations,
  objectSchema,
  requestMedia,
  resolveSchema,
  resolveServerUrl,
  sdkArguments,
  sdkIdentifier as snake,
  successMedia,
  successMediaEntries,
  successSchema,
} from "../openapi";

interface PythonOperation extends ApiOperation {
  arguments: SdkArgument[];
  contentType?: string;
  name: string;
  responseName?: string;
  responseSchema?: JsonSchema;
  responseText?: boolean;
}

function pascal(value: string): string {
  const name = snake(value);
  return `${name.startsWith("_") ? "_" : ""}${name
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")}`;
}

function quote(value: unknown): string {
  if (value === null) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return JSON.stringify(value);
}

function pythonDocstringText(value: string, indentation = ""): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"""', '\\"\\"\\"')
    .replaceAll("\r", "")
    .replaceAll("\n", `\n${indentation}`);
}

function isNullable(document: OpenApiDocument, schema: JsonSchema, depth = 0): boolean {
  if (depth > 10) return false;
  const union = schema.oneOf ?? schema.anyOf;
  let nullable = false;
  if (schema.const !== undefined) nullable = schema.const === null;
  else if (schema.enum) nullable = schema.enum.includes(null);
  else if (schema.nullable === true) nullable = true;
  else if (schema.type !== undefined)
    nullable = schema.type === "null" || (Array.isArray(schema.type) && schema.type.includes("null"));
  else if (union)
    nullable = union.some((variant) => isNullable(document, resolveSchema(document, variant) ?? variant, depth + 1));
  else nullable = !schema.properties && !schema.required;
  return (
    nullable &&
    (schema.allOf ?? []).every((item) => {
      const resolved = resolveSchema(document, item) ?? item;
      return isNullable(document, resolved, depth + 1);
    })
  );
}

function literalValues(document: OpenApiDocument, input: JsonSchema, depth = 0): unknown[] | undefined {
  if (depth > 10) return undefined;
  const schema = resolveSchema(document, input) ?? input;
  if (schema.const !== undefined) return [schema.const];
  if (schema.enum?.length) return schema.enum;
  const variants = schema.oneOf ?? schema.anyOf;
  if (!variants?.length) return undefined;
  const values = variants.map((variant) => literalValues(document, variant, depth + 1));
  return values.every((value) => value !== undefined) ? values.flatMap((value) => value ?? []) : undefined;
}

function objectUnion(document: OpenApiDocument, schema: JsonSchema | undefined): JsonSchema[] | undefined {
  const variants = schema?.oneOf ?? schema?.anyOf;
  return variants?.length && variants.every((item) => objectSchema(document, item)?.properties) ? variants : undefined;
}

function pythonType(document: OpenApiDocument, input: JsonSchema | undefined, collection = "list"): string {
  const schema = resolveSchema(document, input);
  if (!schema) return "Any";
  const nullable = isNullable(document, schema);
  const result = (type: string) =>
    nullable && type !== "Any" && !type.split(" | ").includes("None") ? `${type} | None` : type;
  if (schema.const === null) return "None";
  if (schema.const !== undefined) return result(`Literal[${quote(schema.const)}]`);
  if (schema.enum?.length) return result(`Literal[${schema.enum.map(quote).join(", ")}]`);
  const variants = schema.oneOf ?? schema.anyOf;
  if (variants?.length) {
    if (objectUnion(document, schema)) return result("dict[str, Any]");
    const literalVariants = literalValues(document, schema);
    if (literalVariants) {
      const values = [...new Set(literalVariants)];
      const nonNull = values.filter((value) => value !== null);
      return result(
        `${nonNull.length ? `Literal[${nonNull.map(quote).join(", ")}]` : ""}${values.includes(null) ? `${nonNull.length ? " | " : ""}None` : ""}`,
      );
    }
    const types = [...new Set(variants.flatMap((item) => pythonType(document, item, collection).split(" | ")))];
    if (schema.oneOf === undefined && schema.anyOf && types.includes("Any")) return "Any";
    return result([...types.filter((type) => type !== "None"), ...types.filter((type) => type === "None")].join(" | "));
  }
  const type = Array.isArray(schema.type) ? schema.type.find((item) => item !== "null") : schema.type;
  if (type === "null") return "None";
  if (schema.format === "binary") return result("BinaryIO");
  if (type === "string") return result("str");
  if (type === "integer") return result("int");
  if (type === "number") return result("float");
  if (type === "boolean") return result("bool");
  if (type === "array") return result(`${collection}[${pythonType(document, schema.items, collection)}]`);
  if (type === "object" || schema.properties) return result("dict[str, Any]");
  return result("Any");
}

function isTextResponse(document: OpenApiDocument, media: [string, MediaType] | undefined): boolean {
  if (!media || media[0] === "application/json" || media[0].endsWith("+json")) return false;
  const schema = resolveSchema(document, media[1].schema);
  if (schema?.format === "binary") return false;
  if (media[0].startsWith("text/")) return true;
  const type = Array.isArray(schema?.type) ? schema.type.find((item) => item !== "null") : schema?.type;
  return Boolean(type === "string" || schema?.enum?.every((value) => typeof value === "string"));
}

function responseMode(document: OpenApiDocument, media: [string, MediaType]): "binary" | "json" | "text" {
  if (media[0] === "application/json" || media[0].endsWith("+json")) return "json";
  return isTextResponse(document, media) ? "text" : "binary";
}

function validateOperation(document: OpenApiDocument, operation: ApiOperation): void {
  const requirements = operation.security ?? document.security ?? [];
  if (
    requirements.length &&
    requirements.every((requirement) => Object.keys(requirement).length) &&
    !getAuthentication(document, operation)
  ) {
    throw new Error(`Unsupported authentication scheme: ${operation.method.toUpperCase()} ${operation.path}`);
  }
  const unsupported = (operation.parameters ?? []).find(
    (parameter) => parameter.in === "path" && parameter.style && parameter.style !== "simple",
  );
  if (unsupported) throw new Error(`Unsupported path style: ${unsupported.style}`);
  if (operation.parameters?.some((parameter) => parameter.in === "query" && parameter.allowReserved)) {
    throw new Error("Unsupported query parameter: allowReserved");
  }
  const structuredParameter = operation.parameters?.find((parameter) => {
    const schema = resolveSchema(document, parameter.schema);
    const type = Array.isArray(schema?.type) ? schema.type.find((item) => item !== "null") : schema?.type;
    return (
      (parameter.in === "header" || parameter.in === "cookie") &&
      (type === "array" || type === "object" || schema?.properties)
    );
  });
  if (structuredParameter) {
    throw new Error(`Unsupported ${structuredParameter.in} parameter: ${structuredParameter.name}`);
  }
  const media = requestMedia(operation);
  if (media && !media[1].schema) throw new Error(`Unsupported schema-less request body: ${media[0]}`);
  if (media?.[1].encoding && Object.keys(media[1].encoding).length) {
    throw new Error(`Unsupported request body encoding: ${media[0]}`);
  }
  const responseModes = new Set(successMediaEntries(operation).map((item) => responseMode(document, item)));
  if (responseModes.size > 1) {
    throw new Error(`Unsupported mixed successful response media: ${operation.method.toUpperCase()} ${operation.path}`);
  }
}

function prepare(document: OpenApiDocument): Map<string, PythonOperation[]> {
  const resources = new Map<string, PythonOperation[]>();
  for (const operation of getOperations(document)) {
    validateOperation(document, operation);
    const media = successMedia(operation);
    const responseSchema = successSchema(document, operation);
    const resource = operation.resource;
    const values = resources.get(resource) ?? [];
    const name = operation.sdkMethod;
    values.push({
      ...operation,
      arguments: sdkArguments(document, operation),
      contentType: requestMedia(operation)?.[0],
      name,
      responseName:
        responseSchema && pythonType(document, responseSchema) !== "None"
          ? `${pascal(operation.tag)}${pascal(name)}Response`
          : undefined,
      responseSchema,
      responseText: isTextResponse(document, media),
    });
    resources.set(resource, values);
  }
  return resources;
}

function objectVariants(document: OpenApiDocument, input: JsonSchema | undefined, name: string): string {
  const schema = resolveSchema(document, input);
  const variants = objectUnion(document, schema);
  if (!variants) return "";
  const shapes = variants.map((item) => {
    const variant = objectSchema(document, { allOf: [{ ...schema, oneOf: undefined, anyOf: undefined }, item] });
    const keys = Object.entries(variant?.properties ?? {})
      .filter(([, property]) => {
        const negated = resolveSchema(document, property)?.not;
        const matchesAll =
          negated === true ||
          (typeof negated === "object" && !Object.keys(resolveSchema(document, negated) ?? {}).length);
        return !matchesAll; // `not: true` or `not: {}` forbids the key in this variant
      })
      .map(([key, property]) => {
        const values = literalValues(document, property);
        return `${key}${variant?.required?.includes(key) ? "" : "?"}${values ? `: ${values.map((value) => JSON.stringify(value)).join("|")}` : ""}`;
      });
    return `{${keys.join(", ")}}`;
  });
  return `\n                ${pythonDocstringText(`Valid ${name} objects (? marks an optional key): ${shapes.join(" or ")}`)}`;
}

function docstring(document: OpenApiDocument, operation: PythonOperation, returnType: string): string {
  const lines = [
    `        """${pythonDocstringText((operation.summary ?? operation.name).replace(/\.$/, ""), "        ")}.`,
  ];
  if (operation.description) lines.push("", `        ${pythonDocstringText(operation.description, "        ")}`);
  lines.push("", "        Args:");
  for (const argument of operation.arguments) {
    lines.push(
      `            ${argument.pythonName} (${pythonType(document, argument.schema, "Sequence")}${argument.required ? "" : ", optional"}): ${pythonDocstringText(argument.description, "                ")}${objectVariants(document, argument.schema, argument.pythonName)}`,
    );
  }
  lines.push(
    "            timeout (float | tuple[float, float], optional): Request timeout override in seconds, or (connect, read).",
    "            extra_headers (dict[str, str], optional): Additional request headers.",
  );
  lines.push("", "        Returns:", `            (${returnType}): The API response.`);
  lines.push(
    "",
    "        Raises:",
    "            (APIError): If the API returns an unsuccessful response.",
    '        """',
  );
  return lines.join("\n");
}

function methodSource(document: OpenApiDocument, operation: PythonOperation, async: boolean): string {
  const required = operation.arguments.filter((argument) => argument.required);
  const optional = operation.arguments.filter((argument) => !argument.required);
  const pathArguments = required.filter((argument) => argument.location === "path");
  const keywordArguments = [...required.filter((argument) => argument.location !== "path"), ...optional];
  const signature = [
    "self",
    ...pathArguments.map((argument) => `${argument.pythonName}: ${pythonType(document, argument.schema, "Sequence")}`),
    ...(keywordArguments.length ? ["*"] : []),
    ...keywordArguments.map((argument) => {
      const type = pythonType(document, argument.schema, "Sequence");
      return argument.required
        ? `${argument.pythonName}: ${type}`
        : `${argument.pythonName}: ${type} | NotGiven = NOT_GIVEN`;
    }),
    "timeout: float | tuple[float, float] | None = None",
    "extra_headers: dict[str, str] | None = None",
  ].join(", ");
  const returnType = operation.responseName ?? pythonType(document, operation.responseSchema);
  const serverOverride = operation.server && operation.server !== document.servers?.[0];
  const server = serverOverride && operation.server ? expandServerUrl(operation.server) : undefined;
  const relativeServer = server && !/^[a-z][a-z\d+.-]*:\/\//i.test(server);
  const operationPath =
    serverOverride && server && !relativeServer
      ? `${resolveServerUrl(document, "http://localhost:3000", operation)}/${operation.path.replace(/^\//, "")}`
      : operation.path;
  let path = operationPath;
  for (const argument of pathArguments) {
    path = path.replace(
      `{${argument.name}}`,
      `{_path_parameter(${argument.pythonName}, explode=${argument.explode === true ? "True" : "False"}, allow_reserved=${argument.allowReserved === true ? "True" : "False"})}`,
    );
  }
  const query = operation.arguments.filter((argument) => argument.location === "query");
  const headers = operation.arguments.filter((argument) => argument.location === "header");
  const cookies = operation.arguments.filter((argument) => argument.location === "cookie");
  const body = operation.arguments.filter((argument) => argument.location === "body");
  const binary = body.filter((argument) => resolveSchema(document, argument.schema)?.format === "binary");
  const data = body.filter((argument) => resolveSchema(document, argument.schema)?.format !== "binary");
  const wholeBody = body.find((argument) => argument.wholeBody);
  const multipartBody =
    wholeBody && operation.contentType === "multipart/form-data" ? objectSchema(document, wholeBody.schema) : undefined;
  const multipartBinary = Object.entries(multipartBody?.properties ?? {})
    .filter(([, schema]) => resolveSchema(document, schema)?.format === "binary")
    .map(([name]) => name);
  const json = operation.contentType === "application/json" || operation.contentType?.endsWith("+json");
  const authentication = getAuthentication(document, operation);
  const options = [
    "timeout=timeout",
    "extra_headers=extra_headers",
    relativeServer ? `server=${quote(server)}` : "",
    authentication ? `auth=(${quote(authentication.header)}, ${quote(authentication.prefix)})` : "",
    operation.responseText ? "text=True" : "",
    query.length
      ? `params=[${query
          .map(
            (item) =>
              `*_query_parameter(${quote(item.name)}, ${item.pythonName}, style=${quote(item.style ?? "form")}, explode=${item.explode === false ? "False" : "True"})`,
          )
          .join(", ")}]`
      : "",
    headers.length ||
    (operation.contentType && !["application/json", "multipart/form-data"].includes(operation.contentType))
      ? `headers={${[
          ...headers.map((item) => `${quote(item.name)}: ${item.pythonName}`),
          ...(operation.contentType && !["application/json", "multipart/form-data"].includes(operation.contentType)
            ? [`"Content-Type": ${quote(operation.contentType)}`]
            : []),
        ].join(", ")}}`
      : "",
    cookies.length ? `cookies={${cookies.map((item) => `${quote(item.name)}: ${item.pythonName}`).join(", ")}}` : "",
    ["application/x-www-form-urlencoded", "multipart/form-data"].includes(operation.contentType ?? "") &&
    (data.length || multipartBody)
      ? `data=_form_data(${
          wholeBody
            ? `{key: value for key, value in ${wholeBody.pythonName}.items() if key not in ${JSON.stringify(multipartBinary)}}`
            : `{${data.map((item) => `${quote(item.name)}: ${item.pythonName}`).join(", ")}}`
        }, multipart=${operation.contentType === "multipart/form-data" ? "True" : "False"})`
      : "",
    binary.length || multipartBinary.length
      ? wholeBody
        ? `files={key: ${wholeBody.pythonName}[key] for key in ${JSON.stringify(multipartBinary)} if key in ${wholeBody.pythonName}}`
        : `files={${binary.map((item) => `${quote(item.name)}: ${item.pythonName}`).join(", ")}}`
      : "",
    json && body.length
      ? wholeBody
        ? `json=${wholeBody.pythonName}`
        : `json={${body.map((item) => `${quote(item.name)}: ${item.pythonName}`).join(", ")}}`
      : "",
    operation.contentType &&
    !json &&
    !["application/x-www-form-urlencoded", "multipart/form-data"].includes(operation.contentType) &&
    wholeBody
      ? `content=${wholeBody.pythonName}`
      : "",
  ].filter(Boolean);
  const pathValue = path.includes("{") ? `f${quote(path)}` : quote(path);
  const call = `${async ? "await " : ""}self._client.request(${quote(operation.method.toUpperCase())}, ${pathValue}${options.length ? `, ${options.join(", ")}` : ""})`;
  const result = `cast(${returnType}, ${call})`;
  return [
    `    ${async ? "async " : ""}def ${operation.name}(${signature}) -> ${returnType}:`,
    docstring(document, operation, returnType),
    `        return ${result}`,
  ].join("\n");
}

function resourceSource(document: OpenApiDocument, resource: string, operations: PythonOperation[]): string {
  const responseTypes = [...new Set(operations.map((operation) => operation.responseName).filter(Boolean))].sort();
  const imports = responseTypes.length
    ? `from ..types import (\n${responseTypes.map((name) => `    ${name},`).join("\n")}\n)\n`
    : "";
  const className = pascal(resource);
  const methods = operations.map((operation) => methodSource(document, operation, false)).join("\n\n");
  const asyncMethods = operations.map((operation) => methodSource(document, operation, true)).join("\n\n");
  const body = `${methods}\n${asyncMethods}`;
  const types = operations
    .flatMap((operation) => [
      ...operation.arguments.map((argument) => pythonType(document, argument.schema, "Sequence")),
      operation.responseName ?? pythonType(document, operation.responseSchema),
    ])
    .join(" ")
    .replace(/"(?:[^"\\]|\\.)*"/g, "");
  const typingImports = ["Any", "BinaryIO", "Literal"].filter((name) => new RegExp(`\\b${name}\\b`).test(types));
  const typingSource = `${/\bSequence\b/.test(types) ? "from collections.abc import Sequence\n" : ""}from typing import ${[...typingImports, "cast"].join(", ")}\n\n`;
  const clientImports = [
    ...(body.includes("NotGiven") ? ["NOT_GIVEN"] : []),
    "AsyncAPIClient",
    ...(body.includes("NotGiven") ? ["NotGiven"] : []),
    "SyncAPIClient",
    ...(body.includes("_form_data(") ? ["_form_data"] : []),
    ...(body.includes("_path_parameter(") ? ["_path_parameter"] : []),
    ...(body.includes("_query_parameter(") ? ["_query_parameter"] : []),
  ];
  const clientImport = `from .._client import (\n${clientImports.map((name) => `    ${name},`).join("\n")}\n)\n`;
  const tag = pythonDocstringText(operations[0]?.tag ?? className, "    ");
  return `from __future__ import annotations\n\n${typingSource}${clientImport}${imports}\nclass ${className}:\n    """${tag} API operations."""\n\n    def __init__(self, client: SyncAPIClient) -> None:\n        self._client = client\n\n${methods}\n\n\nclass Async${className}:\n    """Asynchronous ${tag} API operations."""\n\n    def __init__(self, client: AsyncAPIClient) -> None:\n        self._client = client\n\n${asyncMethods}\n`;
}

function modelSource(document: OpenApiDocument, resources: Map<string, PythonOperation[]>): string {
  const classes: string[] = [];
  const defined = new Set<string>();
  const generated = new Set<string>();
  const references = new Map<string, string>();

  function possibleTypes(input: JsonSchema, depth = 0): { object: boolean; other: boolean } {
    const schema = resolveSchema(document, input) ?? input;
    if (depth > 10) return { object: true, other: true };
    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
    let result = types.length
      ? { object: types.includes("object"), other: types.some((type) => type !== "object" && type !== "null") }
      : { object: true, other: true };
    if (schema.const !== undefined) {
      result = {
        object: schema.const !== null && typeof schema.const === "object" && !Array.isArray(schema.const),
        other: schema.const !== null && (typeof schema.const !== "object" || Array.isArray(schema.const)),
      };
    } else if (schema.enum) {
      result = {
        object: schema.enum.some((value) => value !== null && typeof value === "object" && !Array.isArray(value)),
        other: schema.enum.some((value) => value !== null && (typeof value !== "object" || Array.isArray(value))),
      };
    }
    const union = schema.oneOf ?? schema.anyOf;
    if (union) {
      const variants = union.map((item) => possibleTypes(item, depth + 1));
      result.object &&= variants.some((item) => item.object);
      result.other &&= variants.some((item) => item.other);
    }
    for (const item of schema.allOf ?? []) {
      const nested = possibleTypes(item, depth + 1);
      result.object &&= nested.object;
      result.other &&= nested.other;
    }
    return result;
  }

  function objectUnion(
    input: JsonSchema | undefined,
    depth = 0,
    objectOnly = false,
  ): { nullable: boolean; variants: JsonSchema[] } | undefined {
    const schema = resolveSchema(document, input);
    if (!schema || depth > 10) return undefined;
    const union = schema.oneOf ?? schema.anyOf;
    if (!union?.length) {
      for (const [index, item] of (schema.allOf ?? []).entries()) {
        const shared = { ...schema, allOf: schema.allOf?.filter((_, itemIndex) => itemIndex !== index) };
        const sharedTypes = possibleTypes(shared);
        const nested = objectUnion(item, depth + 1, objectOnly || (sharedTypes.object && !sharedTypes.other));
        if (!nested) continue;
        const variants: JsonSchema[] = [];
        const nullable = isNullable(document, schema);
        for (const variant of nested.variants) {
          const composed = {
            ...shared,
            allOf: [...(shared.allOf ?? []), variant],
            required: [...new Set([...(shared.required ?? []), ...(variant.required ?? [])])],
          };
          const expanded = objectUnion(composed, depth + 1, objectOnly);
          if (expanded) {
            variants.push(...expanded.variants);
          } else {
            const object = objectSchema(document, composed);
            if (!object?.properties) return undefined;
            variants.push(object);
          }
        }
        return variants.length ? { nullable, variants } : undefined;
      }
      return undefined;
    }
    const shared = { ...schema };
    delete shared.oneOf;
    delete shared.anyOf;
    const sharedAllOf = shared.allOf ?? [];
    const sharedTypes = possibleTypes(shared);
    const constrained = objectOnly || (sharedTypes.object && !sharedTypes.other);
    const objects: JsonSchema[] = [];
    const nullable = isNullable(document, schema);
    for (const variant of union) {
      const resolved = resolveSchema(document, variant) ?? variant;
      if (
        resolved.const === null ||
        (resolved.enum?.length === 1 && resolved.enum[0] === null) ||
        resolved.type === "null" ||
        (Array.isArray(resolved.type) && resolved.type.length === 1 && resolved.type[0] === "null")
      ) {
        continue;
      }
      const types = possibleTypes(resolved);
      if (!types.object) {
        if (constrained) continue;
        return undefined;
      }
      if (types.other && !constrained) return undefined;
      const nested = objectUnion(resolved, depth + 1, constrained);
      const variants = nested?.variants ?? [resolved];
      for (const item of variants) {
        const composed = {
          ...shared,
          allOf: [...sharedAllOf, item as JsonSchema],
          required: [...new Set([...(shared.required ?? []), ...(item.required ?? [])])],
        };
        const expanded = objectUnion(composed, depth + 1, objectOnly);
        if (expanded) {
          objects.push(...expanded.variants);
        } else {
          const merged = objectSchema(document, composed);
          if (!merged?.properties) return undefined;
          objects.push(merged);
        }
      }
    }
    return objects.length ? { nullable, variants: objects } : undefined;
  }

  function modelType(input: JsonSchema | undefined, name: string): string {
    const schema = resolveSchema(document, input);
    if (!schema) return "Any";
    const nullable = isNullable(document, schema);
    const union = objectUnion(schema);
    const effectiveNullable = nullable || (union?.nullable ?? false);
    const result = (type: string) =>
      effectiveNullable && type !== "Any" && !type.split(" | ").includes("None") ? `${type} | None` : type;
    const reference = input?.$ref ? references.get(input.$ref) : undefined;
    if (reference) return defined.has(reference) ? result(reference) : quote(result(reference));
    if (input?.$ref) references.set(input.$ref, name);
    if (schema.format === "binary") return result("bytes");
    if (schema.format === "date-time") return result("str");
    if (union && union.variants.length > 1) {
      const names = union.variants.map((variant, index) => {
        const variantName = `${name}Variant${index + 1}`;
        addModel(variant, variantName);
        return variantName;
      });
      const type = names.join(" | ");
      if (input?.$ref) {
        classes.push(`${name} = ${type}`);
        defined.add(name);
        return result(name);
      }
      return result(type);
    }
    if (!union && (schema.oneOf?.length || schema.anyOf?.length)) return pythonType(document, schema);
    const object = objectSchema(document, schema);
    if (object?.properties) {
      addModel(object, name);
      return result(name);
    }
    const type = Array.isArray(schema.type) ? schema.type.find((item) => item !== "null") : schema.type;
    if (type === "array") return result(`list[${modelType(schema.items, `${name}Item`)}]`);
    if (type === "object" && typeof schema.additionalProperties === "object") {
      return result(`dict[str, ${modelType(schema.additionalProperties, `${name}Value`)}]`);
    }
    return pythonType(document, schema);
  }

  function addModel(schema: JsonSchema, name: string) {
    if (generated.has(name)) return;
    generated.add(name);
    const required = new Set(schema.required ?? []);
    const properties = Object.entries(schema.properties ?? {}).filter(
      ([, value]) => !resolveSchema(document, value)?.writeOnly,
    );
    const fieldNames = allocateSdkIdentifiers(properties.map(([wireName]) => ({ location: "field", name: wireName })));
    const fields = properties.map(([wireName, value], index) => {
      const fieldName = fieldNames[index] ?? snake(wireName);
      const type = modelType(value, `${name}${pascal(fieldName)}`);
      return `${quote(wireName)}: ${required.has(wireName) ? type : `NotRequired[${type}]`}`;
    });
    classes.push(`${name} = TypedDict(${quote(name)}, {${fields.join(", ")}})`);
    defined.add(name);
  }

  for (const operations of resources.values()) {
    for (const operation of operations) {
      if (!operation.responseName) continue;
      const response = resolveSchema(document, operation.responseSchema) ?? operation.responseSchema;
      const union = objectUnion(response);
      if (union && union.variants.length > 1) {
        const valueName = union.nullable ? `${operation.responseName}Value` : operation.responseName;
        if (operation.responseSchema?.$ref && !references.has(operation.responseSchema.$ref)) {
          references.set(operation.responseSchema.$ref, valueName);
        }
        const names = union.variants.map((variant, index) => {
          const name = `${operation.responseName}Variant${index + 1}`;
          addModel(variant, name);
          return name;
        });
        if (union.nullable) {
          classes.push(`${valueName} = ${names.join(" | ")}`);
          defined.add(valueName);
        }
        classes.push(`${operation.responseName} = ${union.nullable ? `${valueName} | None` : names.join(" | ")}`);
        defined.add(operation.responseName);
        continue;
      }
      if (!union && response && (response.oneOf?.length || response.anyOf?.length)) {
        classes.push(`${operation.responseName} = ${modelType(operation.responseSchema, operation.responseName)}`);
        continue;
      }
      const schema = objectSchema(document, operation.responseSchema);
      const nullableObject = !!schema?.properties && !!response && isNullable(document, response);
      const modelName = nullableObject ? `${operation.responseName}Value` : operation.responseName;
      if (schema?.properties) {
        if (operation.responseSchema?.$ref && !references.has(operation.responseSchema.$ref)) {
          references.set(operation.responseSchema.$ref, modelName);
        }
        addModel(schema, modelName);
        if (nullableObject) classes.push(`${operation.responseName} = ${modelName} | None`);
      } else if (operation.responseSchema) {
        const type = modelType(operation.responseSchema, operation.responseName);
        classes.push(`${operation.responseName} = ${type}`);
      }
    }
  }
  const body = classes.join("\n\n\n");
  const code = body.replace(/"(?:[^"\\]|\\.)*"/g, "");
  const typing = ["Any", "Literal", "NotRequired", "TypedDict"].filter((name) =>
    new RegExp(`\\b${name}\\b`).test(code),
  );
  const typingImport = typing.length ? `from typing import ${typing.join(", ")}\n` : "";
  return `from __future__ import annotations\n\n${typingImport}\n${body}\n`;
}

function apiClientSource(async: boolean, hooks: boolean): string {
  const a = async ? "async " : "";
  const w = async ? "await " : "";
  const init = `
    def __init__(
        self,
        *,
        api_key: str | None,
        base_url: str,
        timeout: float | tuple[float, float],
        max_retries: int,
        retry_methods: Sequence[str],
        http_client: requests.Session | None,
    ) -> None:
        self._client = http_client or requests.Session()
        if http_client is None:
            for scheme in ("http://", "https://"):
                self._client.mount(scheme, HTTPAdapter(pool_maxsize=MAX_CONNECTIONS))${hooks ? '\n            self._client.hooks["response"].append(response_hook)' : ""}
        self._base_url = f"{base_url.rstrip('/')}/"
        self._api_key = api_key
        self._timeout = timeout
        self._max_retries = max_retries
        self._retry_methods = {method.upper() for method in retry_methods}

    def _request_kwargs(self, path: str, kwargs: dict[str, Any]) -> dict[str, Any]:
        """Encode one operation's inputs as requests.Session.request arguments."""
        headers = CaseInsensitiveDict(_without_none(kwargs.get("headers") or {}))
        headers.update(kwargs.get("extra_headers") or {})
        if self._api_key and (auth := kwargs.get("auth")):
            headers.setdefault(auth[0], f"{auth[1]}{self._api_key}")
        server = kwargs.get("server")
        data = _without_not_given(kwargs.get("content"))
        if isinstance(data, str):
            data = data.encode()
        elif files := _without_not_given(kwargs.get("files")):
            data = _Multipart(kwargs.get("data") or [], files)
            headers.setdefault("Content-Type", data.content_type)
        elif (body := _json_value(kwargs.get("json"))) is not None:
            data = json.dumps(body, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
            headers.setdefault("Content-Type", "application/json")
        return {
            "url": urljoin(self._base_url, f"{server.rstrip('/')}/{path.lstrip('/')}" if server else path.lstrip("/")),
            "params": kwargs.get("params"),
            "headers": headers,
            "cookies": _without_none(kwargs.get("cookies") or {}),
            "data": kwargs.get("data") if data is None else data,
            "timeout": self._timeout if kwargs.get("timeout") is None else kwargs["timeout"],
            "allow_redirects": False,
            "auth": self._client.auth or (lambda request: request),  # .netrc must not replace the Authorization header
        }
`;
  return `class ${async ? "AsyncAPIClient(SyncAPIClient)" : "SyncAPIClient"}:${async ? '\n    """Run each HTTP attempt of the synchronous client in a worker thread."""\n\n    def __init__(self, **kwargs: Any) -> None:\n        super().__init__(**kwargs)\n        # asyncio.to_thread would allow only CPU count + 4 calls at once and delay the exit of asyncio.run\n        self._executor = ThreadPoolExecutor(MAX_CONNECTIONS)\n' : init}
    ${a}def request(self, method: str, path: str, **kwargs: Any) -> Any:
${async ? "        import asyncio\n\n        loop = asyncio.get_running_loop()\n" : ""}        retryable = method.upper() in self._retry_methods
        request_kwargs = self._request_kwargs(path, kwargs)
        for attempt in range(self._max_retries + 1):
            try:
                response = ${async ? "await loop.run_in_executor(\n                    self._executor, partial(copy_context().run, self._client.request, method, **request_kwargs)\n                )" : "self._client.request(method, **request_kwargs)"}
            except requests.RequestException as error:
                if not retryable or attempt == self._max_retries:
                    raise APIConnectionError(str(error) or type(error).__name__) from error
                ${w}${async ? "asyncio" : "time"}.sleep(_retry_delay(None, attempt))
                continue
            if (
                (retryable or (response.status_code == 429 and kwargs.get("json") is not None))
                and attempt < self._max_retries
                and (response.status_code in {408, 409, 429} or response.status_code >= 500)
            ):
                ${w}${async ? "asyncio" : "time"}.sleep(_retry_delay(response, attempt))
                continue
            return _parse_response(response, text=kwargs.get("text", False))
        raise APIConnectionError("Request was not attempted")

    ${a}def close(self) -> None:
${async ? "        self._executor.shutdown(wait=False, cancel_futures=True)\n" : ""}        self._client.close()
`;
}

function clientSource(config: OpenApiConfig): string {
  return `from __future__ import annotations

import json
import os
import time
from collections.abc import Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from functools import partial
from io import TextIOBase
from pathlib import Path
from typing import Any
from urllib.parse import quote, urljoin

import requests
from requests.adapters import HTTPAdapter
from requests.structures import CaseInsensitiveDict
from urllib3.fields import RequestField

${config.python.authProvider ? "from ._auth import get_api_key\n" : ""}from ._exceptions import APIConnectionError, APIError
${config.python.hooksProvider ? "from ._hooks import response_hook\n" : ""}

def _resolve_api_key(api_key: str | None) -> str | None:
    """Resolve explicit credentials, the environment, then the optional provider."""
    if api_key is not None:
        return api_key
    if api_key := os.environ.get(${quote(config.apiKey.environment)}):
        return api_key
    return ${config.python.authProvider ? "get_api_key()" : "None"}


class NotGiven:
    """Sentinel for omitted request values."""

    def __bool__(self) -> bool:
        return False

    def __repr__(self) -> str:
        return "NOT_GIVEN"


NOT_GIVEN = NotGiven()
MAX_CONNECTIONS = 100


def _path_parameter(value: Any, *, explode: bool, allow_reserved: bool) -> str:
    safe = ":/?#[]@!$&'()*+,;=" if allow_reserved else ""

    def encode(item: Any) -> str:
        return quote(str(item), safe=safe)

    if isinstance(value, dict):
        parts = [f"{encode(key)}={encode(item)}" for key, item in value.items()] if explode else [encode(item) for pair in value.items() for item in pair]
        return ",".join(parts)
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return ",".join(encode(item) for item in value)
    return encode(value)


def _wire_value(value: Any) -> str:
    return "" if value is None else str(value).lower() if isinstance(value, bool) else str(value)


def _query_parameter(name: str, value: Any, *, style: str, explode: bool) -> list[tuple[str, str]]:
    if value is None or isinstance(value, NotGiven):
        return []
    if isinstance(value, dict):
        if style == "deepObject":
            return [(f"{name}[{key}]", _wire_value(item)) for key, item in value.items()]
        if explode:
            return [(key, _wire_value(item)) for key, item in value.items()]
        return [(name, ",".join(str(item) for pair in value.items() for item in pair))]
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        if style == "form" and explode:
            return [(name, _wire_value(item)) for item in value]
        separator = " " if style == "spaceDelimited" else "|" if style == "pipeDelimited" else ","
        return [(name, separator.join(str(item) for item in value))]
    return [(name, _wire_value(value))]


def _without_none(values: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in values.items() if value is not None and not isinstance(value, NotGiven)}


def _without_not_given(values: Any) -> Any:
    if isinstance(values, dict):
        return {key: value for key, value in values.items() if not isinstance(value, NotGiven)}
    return None if isinstance(values, NotGiven) else values


def _json_value(value: Any) -> Any:
    """Drop omitted values and turn any sequence into a list so the payload is JSON serializable."""
    if isinstance(value, dict):
        return {key: _json_value(item) for key, item in value.items() if not isinstance(item, NotGiven)}
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return [_json_value(item) for item in value]
    return None if isinstance(value, NotGiven) else value


def _form_data(values: dict[str, Any], *, multipart: bool) -> list[tuple[str, str]]:
    """Encode object fields as JSON parts for multipart bodies and as exploded fields for URL-encoded bodies."""
    fields: dict[str, Any] = {}
    for name, value in _without_not_given(values).items():
        if isinstance(value, dict) and not multipart:
            fields.update(value)
        else:
            fields[name] = value
    return [
        (name, json.dumps(item) if isinstance(item, dict) else _wire_value(item))
        for name, value in fields.items()
        for item in (value if isinstance(value, (list, tuple)) else [value])
    ]


class _Multipart:
    """Multipart body that streams its files, which requests would load into memory."""

    def __init__(self, data: list[tuple[str, str]], files: dict[str, Any]) -> None:
        boundary = os.urandom(16).hex()
        self.content_type = f"multipart/form-data; boundary={boundary}"
        self._parts: list[Any] = []
        named = {
            name: file if isinstance(file, tuple) else (Path(str(getattr(file, "name", "upload"))).name, file)
            for name, file in files.items()
        }
        for name, value in [*data, *named.items()]:
            field = RequestField.from_tuples(name, value)
            content = field.data.encode() if isinstance(field.data, str) else field.data
            if isinstance(content, TextIOBase):
                raise TypeError("Multipart file uploads must be opened in binary mode, not text mode.")
            self._parts += [f"--{boundary}\\r\\n{field.render_headers()}".encode(), content, b"\\r\\n"]
        self._parts.append(f"--{boundary}--\\r\\n".encode())
        known = all(isinstance(part, bytes) or part.seekable() for part in self._parts)
        # requests reads len for Content-Length and sends chunks when it is 0
        self.len = known and sum(
            len(part) if isinstance(part, bytes) else part.seek(0, os.SEEK_END) for part in self._parts
        )

    def __iter__(self) -> Iterator[bytes]:
        for part in self._parts:
            if isinstance(part, bytes):
                yield part
                continue
            if part.seekable():
                part.seek(0)
            while chunk := part.read(65536):
                yield chunk


def _parse_response(response: requests.Response, *, text: bool) -> Any:
    """Return the decoded body of a successful response or raise APIError."""
    if "charset" not in response.headers.get("content-type", "").lower():
        response.encoding = "utf-8"  # requests guesses the encoding, or uses ISO-8859-1 for text
    if not response.ok:
        raise APIError(response.status_code, response.text, response.headers.get("x-request-id"))
    if response.status_code == 204 or not response.content:
        return None
    media_type = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type == "application/json" or media_type.endswith("+json"):
        return json.loads(response.content)
    if text or media_type.startswith("text/"):
        return response.text
    return response.content


def _retry_delay(response: requests.Response | None, attempt: int) -> float:
    if response is not None:
        try:
            return min(max(float(response.headers.get("retry-after", "")), 0.0), 60.0)
        except ValueError:
            pass
    return min(0.5 * 2.0**attempt, 8.0)


${apiClientSource(false, !!config.python.hooksProvider)}

${apiClientSource(true, !!config.python.hooksProvider)}`;
}

const EXCEPTIONS_SOURCE = `from __future__ import annotations

import json
from typing import Any


class APIError(Exception):
    """Error returned by the API."""

    def __init__(self, status_code: int, body: str, request_id: str | None = None) -> None:
        self.status_code = status_code
        self.body = body
        self.request_id = request_id
        super().__init__(f"API request failed with status {status_code}: {body}")

    @property
    def json(self) -> Any:
        """Parsed JSON body, or None when the body is not JSON."""
        try:
            return json.loads(self.body)
        except ValueError:
            return None


class APIConnectionError(Exception):
    """Network error raised while contacting the API."""
`;

function publicClientSource(
  config: OpenApiConfig,
  resources: Map<string, PythonOperation[]>,
  async: boolean,
  baseUrl: string,
): string {
  const className = `${async ? "Async" : ""}${config.python.client}`;
  const apiClient = `${async ? "Async" : "Sync"}APIClient`;
  const imports = [...resources.keys()].map((resource) => `${async ? "Async" : ""}${pascal(resource)}`).sort();
  const properties = [...resources.keys()]
    .map((resource) => `        self.${resource} = ${async ? "Async" : ""}${pascal(resource)}(self._client)`)
    .join("\n");
  const enter = async
    ? `    async def __aenter__(self) -> ${className}:  # noqa: PYI034\n        return self\n\n    async def __aexit__(\n        self,\n        exc_type: type[BaseException] | None,\n        exc: BaseException | None,\n        traceback: object,\n    ) -> None:\n        await self.close()`
    : `    def __enter__(self) -> ${className}:  # noqa: PYI034\n        return self\n\n    def __exit__(\n        self,\n        exc_type: type[BaseException] | None,\n        exc: BaseException | None,\n        traceback: object,\n    ) -> None:\n        self.close()`;
  return `from __future__ import annotations\n\nfrom collections.abc import Sequence\n\nimport requests\n\nfrom ._client import ${apiClient}, _resolve_api_key\nfrom .resources import (\n${imports.map((name) => `    ${name},`).join("\n")}\n)\n\n\nclass ${className}:\n    """Client for the ${pythonDocstringText(config.name, "    ")}."""\n\n    def __init__(\n        self,\n        *,\n        api_key: str | None = None,\n        base_url: str = "${baseUrl}",\n        timeout: float | tuple[float, float] = 60.0,\n        max_retries: int = 2,\n        retry_methods: Sequence[str] = ("GET", "HEAD", "OPTIONS"),\n        http_client: requests.Session | None = None,\n    ) -> None:\n        """Initialize the client.\n\n        Args:\n            api_key (str, optional): API key. Defaults to ${pythonDocstringText(config.apiKey.environment, "            ")}${config.python.authProvider ? " then the configured credential provider" : ""}. Pass an empty string to disable authentication.\n            base_url (str): API base URL.\n            timeout (float | tuple[float, float]): Request timeout in seconds, or (connect, read).\n            max_retries (int): Retries for connection errors and retryable responses.\n            retry_methods (Sequence[str]): HTTP methods safe to repeat after network errors or HTTP 408, 409, 429, and 5xx responses. Defaults to GET, HEAD, OPTIONS. Opt in only when the operation is safe to repeat and its request body can be resent.\n            http_client (requests.Session, optional): Custom HTTP session${config.python.hooksProvider ? ", used as is without the configured response hooks" : ""}.\n        """\n        resolved_api_key = _resolve_api_key(api_key)\n        self._client = ${apiClient}(\n            api_key=resolved_api_key,\n            base_url=base_url,\n            timeout=timeout,\n            max_retries=max_retries,\n            retry_methods=retry_methods,\n            http_client=http_client,\n        )\n${properties}\n\n    ${async ? "async " : ""}def close(self) -> None:\n        """Close the underlying HTTP client."""\n        ${async ? "await " : ""}self._client.close()\n\n${enter}\n`;
}

export async function generatePython(
  document: OpenApiDocument,
  config: OpenApiConfig,
  output: string,
): Promise<number> {
  const resources = prepare(document);
  const version = config.python.version ?? document.info.version;
  if (!/^\d+(\.\d+)*((a|b|rc)\d+)?(\.post\d+)?(\.dev\d+)?$/.test(version)) {
    throw new Error(`Set python.version: contract version "${version}" is not a valid Python package version`);
  }
  const root = `${output}/src/${config.python.package}`;
  const baseUrl = resolveServerUrl(document);
  const readmeExample = [...resources]
    .flatMap(([resource, operations]) => operations.map((operation) => ({ operation, resource })))
    .find(({ operation }) => operation.method === "get" && operation.arguments.every((argument) => !argument.required));
  const license = config.license;
  const licenseText = await Bun.file(license.file).text();
  const authProvider = config.python.authProvider ? await Bun.file(config.python.authProvider).text() : undefined;
  const hooksProvider = config.python.hooksProvider ? await Bun.file(config.python.hooksProvider).text() : undefined;
  const cli = config.python.cli ? await Bun.file(config.python.cli.source).text() : undefined;
  const multipartFiles = Object.fromEntries(
    [...resources].flatMap(([resource, operations]) =>
      operations.flatMap((operation) => {
        const body = operation.arguments.find((argument) => argument.wholeBody);
        if (!body || operation.contentType !== "multipart/form-data") return [];
        const files = Object.entries(objectSchema(document, body.schema)?.properties ?? {})
          .filter(([, schema]) => resolveSchema(document, schema)?.format === "binary")
          .map(([name]) => name);
        return files.length ? [[`${resource}.${operation.name}`, files]] : [];
      }),
    ),
  );
  const readme = config.python.readme
    ? await Bun.file(config.python.readme).text()
    : `<div align="center">\n\n# 🔌 ${config.name} Python SDK\n\n[![PyPI - Version](https://img.shields.io/pypi/v/${config.python.project}?logo=pypi&logoColor=white)](https://pypi.org/project/${config.python.project}/)\n[![PyPI - Python Version](https://img.shields.io/pypi/pyversions/${config.python.project}?logo=python&logoColor=gold)](https://pypi.org/project/${config.python.project}/)\n\n</div>\n\nTyped synchronous and asynchronous Python clients generated from the ${config.name} contract.\n\n## 🐍 Installation\n\n\`\`\`bash\n${config.python.install}\n\`\`\`\n\n## 🔑 Authentication\n\nPass your API key directly when creating a client:\n\n\`\`\`python\nfrom ${config.python.package} import ${config.python.client}\n\nclient = ${config.python.client}(api_key="YOUR_API_KEY")\n\`\`\`\n\nAlternatively, set \`${config.apiKey.environment}\` and omit the \`api_key\` argument.\n\n## 🚀 Usage\n\nResources are grouped under one client and support context-manager cleanup:\n\n\`\`\`python\nfrom ${config.python.package} import ${config.python.client}\n\nwith ${config.python.client}() as client:\n    ${readmeExample ? `response = client.${readmeExample.resource}.${readmeExample.operation.name}()` : "..."}\n\`\`\`\n\nEvery resource is also available through the asynchronous client:\n\n\`\`\`python\nimport asyncio\n\nfrom ${config.python.package} import Async${config.python.client}\n\n\nasync def main():\n    async with Async${config.python.client}() as client:\n        ${readmeExample ? `response = await client.${readmeExample.resource}.${readmeExample.operation.name}()` : "..."}\n\n\nasyncio.run(main())\n\`\`\`\n\n## ✨ Features\n\n- Typed synchronous and asynchronous resource clients\n- Multipart uploads and custom HTTP clients\n- Automatic retries for temporary failures\n- Structured API and connection errors\n- Context-manager cleanup\n\n## 📄 License\n\nThis SDK is licensed under the [${license.id.replace("-only", "")} License](${license.url ?? "LICENSE"}).\n${config.repository ? `\n## 🤝 Support\n\nFor bug reports and feature requests, open an issue at [${config.repository}/issues](${config.repository}/issues).\n` : ""}`;
  const projectUrls = config.repository
    ? `\n\n[project.urls]\nRepository = "${config.repository}"\nIssues = "${config.repository}/issues"`
    : "";
  const people = (values: Array<{ email?: string; name: string }> | undefined) =>
    values
      ?.map(
        ({ email, name }) => `{ name = ${JSON.stringify(name)}${email ? `, email = ${JSON.stringify(email)}` : ""} }`,
      )
      .join(", ");
  const projectMetadata = [
    `description = ${JSON.stringify(config.python.description ?? `Python client for ${config.name}`)}`,
    `requires-python = ${JSON.stringify(config.python.requiresPython ?? ">=3.11")}`,
    config.python.authors?.length ? `authors = [${people(config.python.authors)}]` : "",
    config.python.maintainers?.length ? `maintainers = [${people(config.python.maintainers)}]` : "",
    config.python.keywords?.length ? `keywords = ${JSON.stringify(config.python.keywords)}` : "",
    config.python.classifiers?.length ? `classifiers = ${JSON.stringify(config.python.classifiers, null, 4)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  await rm(output, { force: true, recursive: true });
  await Promise.all([
    Bun.write(
      `${output}/pyproject.toml`,
      `[build-system]\nrequires = ["uv_build>=0.12.3,<0.13"]\nbuild-backend = "uv_build"\n\n[project]\nname = "${config.python.project}"\nversion = "${version}"\n${projectMetadata}\nreadme = "README.md"\nlicense = "${license.id}"\nlicense-files = ["LICENSE"]\ndependencies = ["requests>=2.32.0"]${projectUrls}${config.python.cli ? `\n\n[project.scripts]\n${JSON.stringify(config.python.cli.command)} = "${config.python.package}.cli:main"` : ""}\n\n[tool.ruff]\nline-length = 120\n\n[tool.uv.build-backend]\nmodule-name = "${config.python.package}"\n`,
    ),
    Bun.write(`${output}/README.md`, readme),
    Bun.write(`${output}/LICENSE`, licenseText),
    ...(authProvider === undefined ? [] : [Bun.write(`${root}/_auth.py`, authProvider)]),
    ...(hooksProvider === undefined ? [] : [Bun.write(`${root}/_hooks.py`, hooksProvider)]),
    ...(cli === undefined
      ? []
      : [
          Bun.write(`${root}/cli.py`, cli),
          Bun.write(`${root}/_cli_metadata.py`, `MULTIPART_FILES = ${JSON.stringify(multipartFiles)}\n`),
        ]),
    Bun.write(`${root}/_client.py`, clientSource(config)),
    Bun.write(`${root}/_exceptions.py`, EXCEPTIONS_SOURCE),
    Bun.write(`${root}/client.py`, publicClientSource(config, resources, false, baseUrl)),
    Bun.write(`${root}/async_client.py`, publicClientSource(config, resources, true, baseUrl)),
    Bun.write(`${root}/types.py`, modelSource(document, resources)),
    Bun.write(`${root}/py.typed`, ""),
  ]);

  const resourceExports: string[] = [];
  for (const [resource, operations] of resources) {
    await Bun.write(`${root}/resources/${resource}.py`, resourceSource(document, resource, operations));
    resourceExports.push(
      `from .${resource} import ${pascal(resource)} as ${pascal(resource)}`,
      `from .${resource} import Async${pascal(resource)} as Async${pascal(resource)}`,
    );
  }
  await Bun.write(`${root}/resources/__init__.py`, `${resourceExports.sort().join("\n")}\n`);
  await Bun.write(
    `${root}/__init__.py`,
    `from ._client import NOT_GIVEN, NotGiven\nfrom ._exceptions import APIConnectionError, APIError\nfrom .async_client import Async${config.python.client}\nfrom .client import ${config.python.client}\n\n__all__ = ${JSON.stringify(["NOT_GIVEN", ...["APIConnectionError", "APIError", `Async${config.python.client}`, "NotGiven", config.python.client].sort()])}\n`,
  );
  return [...resources.values()].reduce((count, operations) => count + operations.length, 0);
}
