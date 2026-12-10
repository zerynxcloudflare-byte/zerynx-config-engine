# VPS Performance Parity — Reference and Acceptance Gates

## Reference transport (sanitized)

The supplied reference profile uses:
- Protocol: VMess
- Transport: raw TCP
- TLS: disabled
- TCP header obfuscation: none
- Mux: disabled
- UDP: enabled at the client inbound
- Address and port: intentionally omitted from this public repository
- Client UUID: intentionally omitted; never store live credentials in Git history, source files, issues, or CI logs.

This is a direct client-to-VPS connection. It is not equivalent to the current Config Engine data plane, which is VLESS over WebSocket/TLS to a Cloudflare Worker followed by an outbound TCP socket.

## Engineering consequence

Changing timeouts, frame sizes, labels, or the number of generated profiles cannot remove the protocol and topology differences above. A genuine direct-VMess output requires a server-side VMess listener and a distinct authorized client UUID per subscription (or a server control API that provisions and revokes those UUIDs). Reusing one shared UUID for all subscribers is prohibited because it defeats per-user revocation, attribution, and isolation.

Cloudflare Workers expose HTTP/WebSocket entry points; they are not a raw TCP listener for arbitrary client VMess/TCP sessions. Do not label a Worker WebSocket profile as direct TCP or claim it has VPS parity.

## Benchmark protocol

Compare the reference and candidate from the same client device, same access network, same time window, same test destinations, and same payload sizes. Run at least 20 connection samples and 5 sustained transfer samples per direction.

Record:
- TCP/connect and protocol-handshake latency (median and p95)
- time-to-first-byte (median and p95)
- sustained download and upload throughput (median)
- reconnect success rate and time-to-recover
- packet loss / failed transfer rate where measurable
- CPU and memory pressure on the server side when available

Do not publish a route as VPS-parity until repeated measurements show:
- median throughput at least 95% of the reference in both directions;
- p95 handshake and first-byte latency no more than 10% worse than reference;
- at least 99% successful connection/transfer samples;
- no unexplained disconnects or quota-accounting errors.

These are release gates, not claims about current performance. A successful unit test or HTTP health check is not a network parity benchmark.

## Safe implementation order

1. Keep the current VLESS Worker path available for existing subscriptions.
2. Add a separate, explicitly typed direct-VMess node mode only after server-side provisioning/revocation is available.
3. Store per-subscriber credentials as hashes where possible; return the raw credential only at issuance and never log it.
4. Add protocol-aware subscription serialization and per-node health checks.
5. Benchmark direct reference vs candidate from the same client network.
6. Enable the new mode only after all acceptance gates pass; otherwise keep it disabled.

## Current status

- Existing VLESS/WebSocket transport profiles are tuning variants, not independent VPS routes.
- No direct-VMess node has been provisioned by this change.
- Cloudflare deployment remains paused while the account is suspended.
- No existing D1 database, subscription, user, or production Worker was modified by this documentation change.
