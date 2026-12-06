# Security

Report vulnerabilities privately to the maintainers rather than in a public issue. Billkeeper never stores card
numbers: it only keeps the gateway's reference for a charge. API keys are compared in constant time, request bodies are
limited to 256 KiB, errors never include stack traces, and webhook targets on private networks are refused by default.
