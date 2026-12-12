import type { TransportProfile } from "./transport-profiles";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface GeneratedConfig {
  profile_id: string;
  display_name: string;
  uri: string;
}

function normalizeWorkerHost(value: string): string {
  const host = String(value || "").trim().toLowerCase();
  if (!host || host.length > 253 || host.includes("/") || host.includes("@") || host.includes(":")) {
    throw new TypeError("INVALID_CONFIG_HOST");
  }
  const parsed = new URL("https://" + host);
  if (parsed.hostname !== host || parsed.username || parsed.password || parsed.port || parsed.pathname !== "/") {
    throw new TypeError("INVALID_CONFIG_HOST");
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new TypeError("INVALID_CONFIG_HOST");
  }
  return host;
}

export function buildTransportConfigs(
  clientUuid: string,
  workerHost: string,
  profiles: readonly TransportProfile[],
  port = 443
): GeneratedConfig[] {
  const uuid = String(clientUuid || "").toLowerCase();
  if (!UUID_RE.test(uuid)) throw new TypeError("INVALID_CLIENT_UUID");
  const host = normalizeWorkerHost(workerHost);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("INVALID_CONFIG_PORT");
  if (!Array.isArray(profiles) || profiles.length < 1 || profiles.length > 8) throw new TypeError("INVALID_PROFILE_SET");
  const ids = new Set<string>();
  const output = profiles.map((profile) => {
    const id = String(profile?.id || "");
    const label = String(profile?.label || "").trim();
    if (!/^[a-z0-9-]{2,32}$/.test(id) || !label || label.length > 48 || ids.has(id)) {
      throw new TypeError("INVALID_OR_DUPLICATE_PROFILE");
    }
    ids.add(id);
    const innerPath = new URL("/api/v1/connect", "https://" + host);
    innerPath.searchParams.set("profile", id);
    const params = new URLSearchParams({
      encryption: "none",
      security: "tls",
      sni: host,
      fp: "chrome",
      alpn: "http/1.1",
      type: "ws",
      host,
      path: innerPath.pathname + innerPath.search
    });
    const name = label.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const uri = "vless://" + uuid + "@" + host + ":" + port + "?" + params.toString() + "#ZERYNX-" + name;
    validateTransportConfig(uri, uuid, host, id, port);
    return { profile_id: id, display_name: "ZERYNX · " + label, uri };
  });
  if (new Set(output.map((item) => item.uri)).size !== output.length) {
    throw new Error("DUPLICATE_GENERATED_CONFIG");
  }
  return output;
}

export function validateTransportConfig(
  uri: string,
  expectedUuid: string,
  expectedHost: string,
  expectedProfile: string,
  expectedPort = 443
): true {
  const parsed = new URL(uri);
  if (parsed.protocol !== "vless:" || parsed.username !== expectedUuid.toLowerCase() ||
      parsed.hostname !== expectedHost.toLowerCase() || Number(parsed.port) !== expectedPort ||
      parsed.searchParams.get("encryption") !== "none" || parsed.searchParams.get("security") !== "tls" ||
      parsed.searchParams.get("sni") !== expectedHost.toLowerCase() ||
      parsed.searchParams.get("fp") !== "chrome" || parsed.searchParams.get("alpn") !== "http/1.1" ||
      parsed.searchParams.get("type") !== "ws" || parsed.searchParams.get("host") !== expectedHost.toLowerCase()) {
    throw new Error("GENERATED_CONFIG_HEADER_INVALID");
  }
  const inner = new URL(parsed.searchParams.get("path") || "", "https://" + expectedHost);
  if (inner.origin !== "https://" + expectedHost.toLowerCase() ||
      inner.pathname !== "/api/v1/connect" || inner.searchParams.get("profile") !== expectedProfile ||
      [...inner.searchParams.keys()].some((key) => key !== "profile")) {
    throw new Error("GENERATED_CONFIG_TRANSPORT_PATH_INVALID");
  }
  return true;
}
