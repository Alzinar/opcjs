---
name: researcher
description: 'Use whenever more information about the OPC UA specification or OPC UA profiles is needed: questions about services, encodings, data types, nodes, information models, companion specifications, security policies, facets or conformance units, including while planning, implementing or reviewing code. Also use for OPC UA related UI (address-space browsers, machine model UIs, operator/engineering UIs).'
---

# OPC UA Research Skill

Use this skill whenever a task depends on what the OPC UA specification or profiles say.
Do not answer from memory and do not invent OPC UA semantics. If neither source below
has the answer, say so and mark anything from your own knowledge as unverified.

## Specification: MCP server `opc-ua-reference`

- `search_terms`: term lookup across specs
- `search_text`: full-text search in one spec (needs a document number, e.g. `OPC-10000-4`)
- `search_nodes`: nodes of information models
- `search_cu`: conformance units

An empty result does not mean the spec says nothing. For profiles, use the API below.
Online spec text: `https://reference.opcfoundation.org/`.

## Profiles: REST API of profiles.opcfoundation.org

Use this for anything about profiles, facets, security policies and conformance units.
The website itself is rendered with JavaScript, so fetching its pages returns no content.
Use `curl` against the JSON API instead. The data is in `result`; descriptions contain HTML.

Base URL: `https://profiles.opcfoundation.org/api/`

| Request | Returns |
|---|---|
| `profilegroup/` | versions; `UACore 1.05` is id `171` |
| `category/?pg=171&rs=3&all=1` | categories (Server, Client, Security, Transport, ...) |
| `profilefolder/?pg=171&rs=3` | folders |
| `profile/?pg=171&rs=3` | all profiles and facets |
| `profilefolder/profiles/{folderId}?pg=171&rs=3` | profiles in a folder |
| `profile/get/{id}` | one profile: `profileUri`, `description`, `releaseStatus` |
| `profile/includedconformanceunits/{id}?pg=171&rs=3` | its conformance units |
| `profile/includedprofiles/{id}?pg=171&rs=3` | profiles it includes |

- Always pass `pg` and `rs` to list requests; without them the result can be empty.
- `releaseStatus`: 1 Draft, 2 Release Candidate, 3 Released, 4 Deprecated, 5 Archived.
  Always report it, because deprecated profiles are listed next to released ones.
- A wrong path returns the website's HTML with status 200, so check that the response is JSON.

### Security policies

Folder `474` holds the ClientServer security policies, folder `473` the PubSub ones.
The algorithms and key lengths of a policy are its conformance units
(`SymmetricEncryptionAlgorithm_*`, `KeyDerivationAlgorithm_*`, `*_Limits`, ...).

```bash
curl -sS 'https://profiles.opcfoundation.org/api/profilefolder/profiles/474?pg=171&rs=3'
curl -sS 'https://profiles.opcfoundation.org/api/profile/includedconformanceunits/2059?pg=171&rs=3'  # Basic256Sha256
```

## OPC UA related UI

When creating, reviewing or improving UI for OPC UA data:

1. Look up the relevant OPC UA entities.
2. Derive labels, descriptions, hierarchy, required fields and relations from the reference data.
3. Use descriptions as tooltips or help text where useful.
4. Do not guess type names, reference types, modelling rules or node semantics.
