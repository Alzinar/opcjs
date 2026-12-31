# Base Info Engineering Units

**Facet**: Core 2022 Server Facet  
**Type**: Optional  
**Status**: ✅ Implemented  

## Description

The server must support defining Variables that include the `EngineeringUnits` Property. This Property uses the `EUInformation` DataType, which by default represents UN/CEFACT "Codes for Units of Measurement". If a different EU representation is required, the `EUInformation.namespaceUri` indicates the alternate namespace.

**Server responsibilities**:
- Add an `EngineeringUnits` Property (`EUInformation` DataType) to Variable Nodes that represent measured values with physical units.
- Populate `EUInformation` with:
  - `namespaceUri` — `http://www.opcfoundation.org/UA/units/un/cefact` for standard UN/CEFACT units
  - `unitId` — the UN/CEFACT numeric code
  - `displayName` — e.g. `"m/s"`
  - `description` — e.g. `"metre per second"`

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-8 | §5.6.3 | EUInformation DataType |
| profiles.opcfoundation.org | [CU 2745](https://profiles.opcfoundation.org/conformanceunit/2745) | Base Info Engineering Units |

## Implementation

**Files**:
- `pkg/server/src/addressSpace/addressSpace.ts` — registers the `EUInformation` DataType (`i=887`). `ref/opcjs/RefServer/addressSpace.ts` has an example: `Temperature` with the Property `EngineeringUnits`.
- `pkg/base` — `EUInformation` class and its encoders/decoders already existed in the generated schema.
