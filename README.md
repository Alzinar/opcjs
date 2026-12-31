# opcuajs
OPC UA in javascript

## AI Assistance
This project was developed with the assistance of artificial intelligence (AI) tools. AI-generated code, suggestions, and documentation were reviewed, modified, and validated by the maintainers before inclusion in this repository.

The maintainers remain responsible for the design, implementation, security, and correctness of the software.

## Changes

See the [changelog](CHANGELOG.md), which also lists the breaking changes of each version.

## Testing

| Kind | Location | Run | Goal |
|---|---|---|---|
| Unit tests | `pkg/*/tests` | `npm run test:unit` (all packages, or inside one package) | no network, mocks  |
| Integration tests | `tst` | `npm run test:int` | test the library against itself and different other frameworks |

Run all: `npm run test`.