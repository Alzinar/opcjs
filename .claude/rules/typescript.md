---
description: 'Guidelines for building TypeScript code'
paths:
  - '**/*.ts'
---

# TypeScript Development

## TypeScript Instructions

- Always use the latest TypeScript version and enable strict mode (`"strict": true` in `tsconfig.json`).
- Write clear and concise JSDoc comments for every exported function, class, and type.

## General Instructions

- Make only high confidence suggestions when reviewing code changes.
- Write code with good maintainability practices, including comments on why certain design decisions were made.
- Handle edge cases and write clear error handling.
- For libraries or external dependencies, mention their usage and purpose in comments.

## File Organization

- Prefer one primary class, interface or type per file; closely related types may share a file.
- Name files after their main export in `PascalCase` (`OpcUaClient.ts`); name utility files in `camelCase` by purpose (`nodeIdParser.ts`).

## Naming Conventions

- Use `PascalCase` for classes, types, interfaces, and enums.
- Use `camelCase` for variables, function names, and object properties.
- Use `UPPER_SNAKE_CASE` for module-level constants that are truly constant.
- Prefix boolean variables and properties with `is`, `has`, or `can` (e.g., `isLoading`, `hasError`).
- Do **not** prefix interfaces with `I`; use descriptive names instead (e.g., `UserService`, not `IUserService`).
- Use `private` / `protected` instead of an underscore prefix; only a getter/setter backing field may start with `_`.
- Name generic type parameters with a single uppercase letter or a descriptive `T` name (`TRequest`, `TResponse`).

## Formatting

- Use single quotes, no semicolons, a 100-character line width and trailing commas.
- Always add a blank line between import groups: external packages, then internal workspace imports, then relative imports.
- Prefer arrow functions over `function` declarations for callbacks.
- Indent with 2 spaces.
- Put the opening brace on the same line, and always use braces, even for single-line blocks.
- Use one blank line between methods and between logical sections; none at the start or end of a block.

## Functions and Classes

- Prefer `function` declarations for top-level functions; use arrow functions for callbacks and short utilities.
- Declare explicit return types on all public functions and methods.
- Order parameters: required, optional, rest. Put default values in the signature.
- Order class members: static properties, static methods, instance properties (public, protected, private), constructor, getters/setters, public, protected, private methods.
- Prefer `async`/`await` over promise chains; run independent operations with `Promise.all`.

## TypeScript Type System

- Prefer `type` aliases for object shapes and union/intersection types; use `interface` only when declaration merging is needed.
- Always use `import type` when importing a type that is not used as a value.
- Do not use `any`; use `unknown` for truly unknown inputs and narrow the type before use.
- Avoid non-null assertions (`!`); use optional chaining (`?.`) and nullish coalescing (`??`) instead.
- Enable and respect all strict compiler options: `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`.
- Prefer `const` over `let`; never use `var`.
- Use `as const` for literal tuples and objects whose shape should not widen.

## Enumerations

- Prefer `const enum` for generated OPC UA types; use a regular `enum` when the values are needed at runtime.
- Assign every enum member an explicit value, one member per line.

## Error Handling

- Wrap async operations in try/catch; never silently swallow errors.
- Provide meaningful error messages with enough context to diagnose the issue.
- Validate external data (API responses, user input) at the boundary before using it.
- Throw custom error classes that extend `Error` and set `name`; handle specific types and re-throw unexpected errors.

## Comments and Documentation

- Use `@param`, `@returns` and `@throws` in JSDoc where they apply.
- Use `//` for inline comments and explain why, not what.
- Mark open points with `TODO:`, `FIXME:` or `NOTE:`.

## Null and Undefined

- Prefer `undefined` over `null` for optional values in application code; treat `null` as an intentional "no value" from external sources (e.g., APIs, DOM).
- Use optional chaining (`?.`) and nullish coalescing (`??`) instead of manual null checks.
- Do not use the non-null assertion operator (`!`); narrow types explicitly.

## Imports and Modules

- Use workspace path aliases (e.g., `opcjs-base`) instead of deep relative paths across package boundaries.
- Keep imports sorted: external packages → workspace packages → relative imports.
- Use `import type` for type-only imports to improve build performance and clarity.
- Order relative imports from parent directories before those from the same directory; Node built-ins come first of all.
- Prefer named imports and exports, with one import statement per module.

## Linting

- Each package has its own `eslint.config.js` (e.g., `pkg/client/eslint.config.js`).
- Fix all ESLint warnings and errors before merging.
- Code must pass `tsc --noEmit` and ESLint without errors before committing.
- Do not use `@ts-ignore` or `@ts-expect-error` without a comment explaining why.
- Do not disable ESLint rules with inline comments unless absolutely necessary — prefer fixing the root cause.
- Run `npm run lint` in a package, or `npm run verify` for lint, type checks, build and unit tests.

## Testing

- Always include test cases for critical paths of the application.
- Use Vitest for unit tests.
- Do not emit "Act", "Arrange" or "Assert" comments.
- Copy existing style in nearby files for test method names.
- Put unit tests in `pkg/<name>/tests/` with the `.test.ts` suffix; integration tests live in `tst/`.
- Mock external dependencies at the module level using `vi.mock`.
- Prefer testing behaviour over implementation details.
