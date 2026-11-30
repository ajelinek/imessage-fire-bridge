# imessage-fire-bridge

Bridge between iMessage and Firebase: an open-source, bring-your-own-Firebase relay that copies one
owner's Messages history into their own Firestore and exposes it to any AI client through a remote MCP
server, with a Mac daemon that sends texts.

Status: design and spikes. No release yet.

## Docs

- [D01 Project overview](.specflow/docs/D01-project-overview.md)
- [D02 System architecture](.specflow/docs/D02-system-architecture.md)
- [D03 Data model](.specflow/docs/D03-common-data-model.dbml)
- [D04 Backend architecture](.specflow/docs/D04-backend-architecture.md)
- [D05 Frontend architecture](.specflow/docs/D05-frontend-architecture.md)

## Spikes

The `spike/` package proves the risky parts before the real build:

- **F000**: Firestore Enterprise outbox in real time, Security Rules, search, and the Mac checks.
- **F001**: the function as an OAuth 2.1 server for MCP. Claude.ai connects through CIMD, and the
  daemon-style CLI uses DCR, PKCE and a Keychain refresh token.

Setup steps: [spike/SETUP.md](spike/SETUP.md). Results: [spike/FINDINGS.md](spike/FINDINGS.md).
