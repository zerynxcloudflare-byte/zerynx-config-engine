export const TRANSPORT_PROFILES = [
  { id: "balanced", label: "Balanced", handshakeTimeoutMs: 12000, connectTimeoutMs: 8000, clientBufferHighWaterBytes: 1048576, maxFrameBytes: 2097152 },
  { id: "low-latency", label: "Low Latency", handshakeTimeoutMs: 9000, connectTimeoutMs: 5000, clientBufferHighWaterBytes: 262144, maxFrameBytes: 1048576 },
  { id: "stable", label: "Stable", handshakeTimeoutMs: 25000, connectTimeoutMs: 12000, clientBufferHighWaterBytes: 524288, maxFrameBytes: 2097152 },
  { id: "mobile", label: "Mobile Network", handshakeTimeoutMs: 30000, connectTimeoutMs: 15000, clientBufferHighWaterBytes: 262144, maxFrameBytes: 1048576 },
  { id: "compatibility", label: "Compatibility", handshakeTimeoutMs: 20000, connectTimeoutMs: 10000, clientBufferHighWaterBytes: 1048576, maxFrameBytes: 2097152 },
  { id: "low-overhead", label: "Low Overhead", handshakeTimeoutMs: 18000, connectTimeoutMs: 9000, clientBufferHighWaterBytes: 262144, maxFrameBytes: 524288 },
  { id: "reconnect", label: "Reconnect Friendly", handshakeTimeoutMs: 30000, connectTimeoutMs: 15000, clientBufferHighWaterBytes: 524288, maxFrameBytes: 2097152 },
  { id: "fallback", label: "Fallback", handshakeTimeoutMs: 25000, connectTimeoutMs: 12000, clientBufferHighWaterBytes: 1048576, maxFrameBytes: 4194304 }
] as const;

export type TransportProfile = typeof TRANSPORT_PROFILES[number];

const LEGACY_PROFILE_IDS: Record<string, TransportProfile["id"]> = {
  "1": "balanced",
  "2": "low-latency",
  "3": "stable",
  "4": "mobile",
  "5": "compatibility",
  "6": "low-overhead",
  "7": "reconnect",
  "8": "fallback"
};

export function getTransportProfile(value: string | null | undefined): TransportProfile {
  const normalized = String(value || "balanced").trim().toLowerCase();
  const id = LEGACY_PROFILE_IDS[normalized] || normalized;
  return TRANSPORT_PROFILES.find((profile) => profile.id === id) || TRANSPORT_PROFILES[0];
}
