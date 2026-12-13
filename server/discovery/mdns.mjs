import dgram from "node:dgram";
import os from "node:os";

export const MDNS_ADDRESS = "224.0.0.251";
export const MDNS_PORT = 5353;
export const SERVICE_TYPE = "_harness-hub._tcp.local";

export const DNS_TYPE = Object.freeze({
  A: 1,
  PTR: 12,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  ANY: 255
});

const DNS_CLASS_IN = 1;
const DNS_CLASS_CACHE_FLUSH = 0x8001;
const DEFAULT_TTL = 120;
const MAX_NAME_POINTER_JUMPS = 16;

function normalizeDnsName(name) {
  return String(name || "")
    .trim()
    .replace(/\.+$/, "");
}

function sanitizeLabel(value, fallback = "harness-hub") {
  const cleaned = String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || fallback;
}

export function encodeDnsName(name) {
  const normalized = normalizeDnsName(name);
  if (!normalized) {
    return Buffer.from([0]);
  }
  const labels = normalized.split(".").filter(Boolean);
  const parts = [];
  for (const rawLabel of labels) {
    const labelBuf = Buffer.from(rawLabel, "utf8");
    const clipped = labelBuf.length > 63 ? labelBuf.subarray(0, 63) : labelBuf;
    parts.push(Buffer.from([clipped.length]), clipped);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

export function decodeDnsName(buf, startOffset = 0) {
  if (!Buffer.isBuffer(buf) || startOffset < 0 || startOffset >= buf.length) {
    return null;
  }
  const labels = [];
  let offset = startOffset;
  let nextOffset = null;
  let jumps = 0;
  const visited = new Set();

  while (offset < buf.length) {
    const len = buf[offset];
    if (len === 0) {
      if (nextOffset === null) {
        nextOffset = offset + 1;
      }
      return { name: labels.join("."), nextOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) {
        return null;
      }
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (ptr >= buf.length || visited.has(ptr) || jumps >= MAX_NAME_POINTER_JUMPS) {
        return null;
      }
      visited.add(ptr);
      if (nextOffset === null) {
        nextOffset = offset + 2;
      }
      offset = ptr;
      jumps += 1;
      continue;
    }
    if ((len & 0xc0) !== 0) {
      return null;
    }
    const end = offset + 1 + len;
    if (end > buf.length) {
      return null;
    }
    labels.push(buf.subarray(offset + 1, end).toString("utf8"));
    offset = end;
  }
  return null;
}

export function encodeTxtRecords(recordMap = {}) {
  const chunks = [];
  for (const [key, rawValue] of Object.entries(recordMap)) {
    if (rawValue === undefined || rawValue === null) continue;
    const entry = `${String(key)}=${String(rawValue)}`;
    const entryBuf = Buffer.from(entry, "utf8");
    const clipped = entryBuf.length > 255 ? entryBuf.subarray(0, 255) : entryBuf;
    chunks.push(Buffer.from([clipped.length]), clipped);
  }
  if (chunks.length === 0) {
    return Buffer.from([0]);
  }
  return Buffer.concat(chunks);
}

export function decodeTxtRecords(rdata) {
  const result = {};
  if (!Buffer.isBuffer(rdata) || rdata.length === 0) {
    return result;
  }
  let offset = 0;
  while (offset < rdata.length) {
    const len = rdata[offset];
    offset += 1;
    if (len === 0) continue;
    if (offset + len > rdata.length) break;
    const item = rdata.subarray(offset, offset + len).toString("utf8");
    offset += len;
    const eqIndex = item.indexOf("=");
    if (eqIndex > 0) {
      result[item.slice(0, eqIndex)] = item.slice(eqIndex + 1);
    } else if (item) {
      result[item] = "true";
    }
  }
  return result;
}

function encodeIpv4(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return Buffer.from(nums);
}

function encodeResourceRecord(name, type, cls, ttl, rdata) {
  const nameBuf = encodeDnsName(name);
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(cls, 2);
  header.writeUInt32BE(Math.max(0, ttl >>> 0), 4);
  header.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, header, rdata]);
}

export function encodeQueryPacket(serviceType = SERVICE_TYPE, qtype = DNS_TYPE.PTR) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);      // ID = 0 for mDNS
  header.writeUInt16BE(0x0000, 2); // Standard query
  header.writeUInt16BE(1, 4);      // QDCOUNT = 1
  const qname = encodeDnsName(serviceType);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(DNS_CLASS_IN, 2);
  return Buffer.concat([header, qname, tail]);
}

export function encodeAnnouncementPacket(service = {}, opts = {}) {
  const serviceType = normalizeDnsName(service.serviceType || SERVICE_TYPE);
  const ttl = Number.isFinite(opts.ttl) ? Math.max(0, Math.floor(opts.ttl)) : DEFAULT_TTL;
  const nodeId = sanitizeLabel(service.nodeId || "node", "node");
  const instanceLabel = sanitizeLabel(
    service.instanceLabel || `${service.name || "harness-hub"}-${nodeId.slice(-6)}`,
    nodeId
  );
  const instanceFqdn = `${instanceLabel}.${serviceType}`;
  const hostLabel = sanitizeLabel(service.hostLabel || service.name || nodeId, nodeId);
  const targetFqdn = `${hostLabel}.local`;
  const port = Number.isInteger(service.port) && service.port > 0 && service.port <= 65535
    ? service.port
    : 18788;

  const harnesses = Array.isArray(service.harnesses) ? service.harnesses.slice(0, 24) : [];
  const apps = Array.isArray(service.apps) ? service.apps.slice(0, 24) : [];

  const txtMap = {
    nodeId: String(service.nodeId || nodeId),
    name: String(service.name || instanceLabel).slice(0, 80),
    mode: service.mode === "node" ? "node" : "hub",
    os: String(service.os || process.platform),
    port: String(port),
    proto: String(service.proto || 1),
    harnesses: harnesses.join(","),
    apps: apps.join(",")
  };

  const ptrRecord = encodeResourceRecord(
    serviceType,
    DNS_TYPE.PTR,
    DNS_CLASS_IN,
    ttl,
    encodeDnsName(instanceFqdn)
  );

  const srvPrefix = Buffer.alloc(6);
  srvPrefix.writeUInt16BE(0, 0);    // priority
  srvPrefix.writeUInt16BE(0, 2);    // weight
  srvPrefix.writeUInt16BE(port, 4); // port
  const srvRdata = Buffer.concat([srvPrefix, encodeDnsName(targetFqdn)]);
  const srvRecord = encodeResourceRecord(
    instanceFqdn,
    DNS_TYPE.SRV,
    DNS_CLASS_CACHE_FLUSH,
    ttl,
    srvRdata
  );

  const txtRecord = encodeResourceRecord(
    instanceFqdn,
    DNS_TYPE.TXT,
    DNS_CLASS_CACHE_FLUSH,
    ttl,
    encodeTxtRecords(txtMap)
  );

  const answers = [ptrRecord, srvRecord, txtRecord];
  const ipv4Buf = encodeIpv4(service.host);
  if (ipv4Buf) {
    answers.push(
      encodeResourceRecord(targetFqdn, DNS_TYPE.A, DNS_CLASS_CACHE_FLUSH, ttl, ipv4Buf)
    );
  }

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);               // ID = 0
  header.writeUInt16BE(0x8400, 2);          // QR=1, AA=1
  header.writeUInt16BE(0, 4);               // QDCOUNT
  header.writeUInt16BE(answers.length, 6);  // ANCOUNT
  header.writeUInt16BE(0, 8);               // NSCOUNT
  header.writeUInt16BE(0, 10);              // ARCOUNT
  return Buffer.concat([header, ...answers]);
}

function decodeResourceRecord(buf, offset) {
  const nameRes = decodeDnsName(buf, offset);
  if (!nameRes) return null;
  const cursor = nameRes.nextOffset;
  if (cursor + 10 > buf.length) return null;

  const type = buf.readUInt16BE(cursor);
  const rawClass = buf.readUInt16BE(cursor + 2);
  const cls = rawClass & 0x7fff;
  const ttl = buf.readUInt32BE(cursor + 4);
  const rdlength = buf.readUInt16BE(cursor + 8);
  const rdataStart = cursor + 10;
  const rdataEnd = rdataStart + rdlength;
  if (rdataEnd > buf.length) return null;

  const rdata = buf.subarray(rdataStart, rdataEnd);
  let data = null;

  if (type === DNS_TYPE.PTR) {
    const ptrName = decodeDnsName(buf, rdataStart);
    data = ptrName ? ptrName.name : null;
  } else if (type === DNS_TYPE.TXT) {
    data = decodeTxtRecords(rdata);
  } else if (type === DNS_TYPE.SRV && rdlength >= 6) {
    const priority = buf.readUInt16BE(rdataStart);
    const weight = buf.readUInt16BE(rdataStart + 2);
    const port = buf.readUInt16BE(rdataStart + 4);
    const targetRes = decodeDnsName(buf, rdataStart + 6);
    if (targetRes) {
      data = { priority, weight, port, target: targetRes.name };
    }
  } else if (type === DNS_TYPE.A && rdlength === 4) {
    data = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`;
  } else if (type === DNS_TYPE.AAAA && rdlength === 16) {
    const groups = [];
    for (let i = 0; i < 16; i += 2) {
      groups.push(rdata.readUInt16BE(i).toString(16));
    }
    data = groups.join(":");
  }

  return {
    record: { name: nameRes.name, type, class: cls, ttl, data },
    nextOffset: rdataEnd
  };
}

export function decodeDnsPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return null;
  }
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  const nscount = buf.readUInt16BE(8);
  const arcount = buf.readUInt16BE(10);

  let offset = 12;
  const questions = [];
  for (let i = 0; i < qdcount; i += 1) {
    const qname = decodeDnsName(buf, offset);
    if (!qname || qname.nextOffset + 4 > buf.length) return null;
    const qtype = buf.readUInt16BE(qname.nextOffset);
    const qclass = buf.readUInt16BE(qname.nextOffset + 2) & 0x7fff;
    questions.push({ name: qname.name, type: qtype, class: qclass });
    offset = qname.nextOffset + 4;
  }

  const readSection = (count) => {
    const list = [];
    for (let i = 0; i < count; i += 1) {
      const decoded = decodeResourceRecord(buf, offset);
      if (!decoded) break;
      list.push(decoded.record);
      offset = decoded.nextOffset;
    }
    return list;
  };

  const answers = readSection(ancount);
  const authorities = readSection(nscount);
  const additionals = readSection(arcount);

  return {
    id,
    flags,
    isResponse: (flags & 0x8000) !== 0,
    questions,
    answers,
    authorities,
    additionals
  };
}

export function extractPeerFromPacket(packet, rinfo = {}, serviceType = SERVICE_TYPE) {
  if (!packet || !packet.isResponse) return null;
  const normalizedService = normalizeDnsName(serviceType).toLowerCase();
  const records = [
    ...(packet.answers || []),
    ...(packet.authorities || []),
    ...(packet.additionals || [])
  ];

  const ptrRecords = records.filter(
    (r) => r.type === DNS_TYPE.PTR && normalizeDnsName(r.name).toLowerCase() === normalizedService && r.data
  );
  const matchingInstances = new Set(ptrRecords.map((r) => normalizeDnsName(r.data).toLowerCase()));

  // Also accept direct SRV/TXT answers scoped to our service suffix
  for (const rec of records) {
    if ((rec.type === DNS_TYPE.SRV || rec.type === DNS_TYPE.TXT) && rec.name) {
      const lower = normalizeDnsName(rec.name).toLowerCase();
      if (lower.endsWith(`.${normalizedService}`)) {
        matchingInstances.add(lower);
      }
    }
  }
  if (matchingInstances.size === 0) return null;

  const ipByHost = new Map();
  for (const rec of records) {
    if (rec.type === DNS_TYPE.A && rec.data && rec.name) {
      ipByHost.set(normalizeDnsName(rec.name).toLowerCase(), rec.data);
    }
  }

  const [instanceKey] = matchingInstances;
  const srv = records.find(
    (r) => r.type === DNS_TYPE.SRV && normalizeDnsName(r.name).toLowerCase() === instanceKey && r.data
  );
  const txtRec = records.find(
    (r) => r.type === DNS_TYPE.TXT && normalizeDnsName(r.name).toLowerCase() === instanceKey && r.data
  );
  const ptr = ptrRecords.find((r) => normalizeDnsName(r.data).toLowerCase() === instanceKey);

  const txt = txtRec?.data || {};
  const ttlCandidates = [ptr?.ttl, srv?.ttl, txtRec?.ttl].filter((v) => typeof v === "number");
  const ttl = ttlCandidates.length > 0 ? Math.min(...ttlCandidates) : DEFAULT_TTL;

  const targetHostKey = srv?.data?.target ? normalizeDnsName(srv.data.target).toLowerCase() : "";
  const host = ipByHost.get(targetHostKey) || rinfo.address || srv?.data?.target || "";
  const port = srv?.data?.port || Number.parseInt(txt.port || "", 10) || 18788;
  const nodeId = txt.nodeId || instanceKey.replace(`.${normalizedService}`, "");
  if (!nodeId || !host) return null;

  const splitCsv = (val) =>
    String(val || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  return {
    nodeId,
    name: txt.name || nodeId,
    mode: txt.mode === "node" ? "node" : "hub",
    host,
    port,
    os: txt.os || "unknown",
    proto: Number.parseInt(txt.proto || "1", 10) || 1,
    harnesses: splitCsv(txt.harnesses),
    apps: splitCsv(txt.apps),
    ttl,
    goodbye: ttl === 0,
    lastSeenMs: Date.now(),
    source: "mdns"
  };
}

export function pickPrimaryLanIpv4() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries || []) {
      if (
        entry.family === "IPv4" &&
        !entry.internal &&
        entry.address &&
        !entry.address.startsWith("169.254.") &&
        !entry.address.startsWith("198.18.") &&
        !entry.address.startsWith("198.19.")
      ) {
        candidates.push(entry.address);
      }
    }
  }
  candidates.sort((a, b) => {
    const score = (ip) => {
      const [first, second] = ip.split(".").map((n) => Number.parseInt(n, 10));
      if (first === 10) return 0;
      if (first === 172 && second >= 16 && second <= 31) return 1;
      if (first === 192 && second === 168) return 2;
      return 3;
    };
    return score(a) - score(b);
  });
  return candidates[0] || "127.0.0.1";
}

export function createMdnsService(opts = {}) {
  const enabled = opts.enabled !== false;
  const serviceType = opts.serviceType || SERVICE_TYPE;
  const getAnnouncement = typeof opts.getAnnouncement === "function" ? opts.getAnnouncement : null;
  const onPeer = typeof opts.onPeer === "function" ? opts.onPeer : () => {};
  const onPeerGoodbye = typeof opts.onPeerGoodbye === "function" ? opts.onPeerGoodbye : () => {};
  const announceIntervalMs = opts.announceIntervalMs || 30_000;

  let socket = null;
  let available = false;
  let started = false;
  let fallbackReason = enabled ? null : "disabled_by_config";
  let timer = null;

  const safeSend = (packet) => {
    if (!socket || !available) return;
    try {
      socket.send(packet, 0, packet.length, MDNS_PORT, MDNS_ADDRESS, () => {});
    } catch {
      // Graceful multicast fallback: ignore transient send errors
    }
  };

  const announce = (ttl = DEFAULT_TTL) => {
    if (!available || !getAnnouncement) return false;
    const service = getAnnouncement();
    if (!service) return false;
    const packet = encodeAnnouncementPacket(
      {
        serviceType,
        host: service.host || pickPrimaryLanIpv4(),
        ...service
      },
      { ttl }
    );
    safeSend(packet);
    return true;
  };

  const browse = () => {
    if (!available) return false;
    const query = encodeQueryPacket(serviceType, DNS_TYPE.PTR);
    safeSend(query);
    return true;
  };

  const start = async () => {
    if (started) return getStatus();
    started = true;
    if (!enabled) {
      available = false;
      fallbackReason = "disabled_by_config";
      return getStatus();
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok, reason = null) => {
        if (settled) return;
        settled = true;
        available = ok;
        fallbackReason = reason;
        if (!ok && socket) {
          try {
            socket.close();
          } catch {
            // ignore close error
          }
          socket = null;
        }
        resolve(getStatus());
      };

      try {
        socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      } catch (err) {
        finish(false, err?.code || err?.message || "socket_create_failed");
        return;
      }

      socket.on("error", (err) => {
        if (!settled) {
          finish(false, err?.code || err?.message || "socket_error");
        } else {
          available = false;
          fallbackReason = err?.code || err?.message || "runtime_socket_error";
        }
      });

      socket.on("message", (msg, rinfo) => {
        const packet = decodeDnsPacket(msg);
        if (!packet) return;

        // Respond to incoming PTR/ANY queries for our service type
        if (!packet.isResponse && getAnnouncement) {
          const wanted = normalizeDnsName(serviceType).toLowerCase();
          const asksForUs = packet.questions.some(
            (q) =>
              normalizeDnsName(q.name).toLowerCase() === wanted &&
              (q.type === DNS_TYPE.PTR || q.type === DNS_TYPE.ANY)
          );
          if (asksForUs) {
            announce(DEFAULT_TTL);
          }
          return;
        }

        const peer = extractPeerFromPacket(packet, rinfo, serviceType);
        if (!peer) return;
        if (peer.goodbye) {
          onPeerGoodbye(peer);
        } else {
          onPeer(peer);
        }
      });

      try {
        socket.bind(MDNS_PORT, () => {
          try {
            socket.setMulticastTTL(255);
            socket.setMulticastLoopback(true);
            let joinedAny = false;
            try {
              socket.addMembership(MDNS_ADDRESS);
              joinedAny = true;
            } catch {
              // Try joining per IPv4 interface
            }
            const ifaces = os.networkInterfaces();
            for (const entries of Object.values(ifaces)) {
              for (const entry of entries || []) {
                if (entry.family === "IPv4" && !entry.internal && entry.address) {
                  try {
                    socket.addMembership(MDNS_ADDRESS, entry.address);
                    joinedAny = true;
                  } catch {
                    // Some interfaces may reject multicast membership
                  }
                }
              }
            }
            if (!joinedAny) {
              finish(false, "multicast_membership_unavailable");
              return;
            }
            available = true;
            fallbackReason = null;
            announce(DEFAULT_TTL);
            browse();
            timer = setInterval(() => {
              announce(DEFAULT_TTL);
              browse();
            }, announceIntervalMs);
            timer.unref();
            finish(true, null);
          } catch (err) {
            finish(false, err?.code || err?.message || "multicast_setup_failed");
          }
        });
      } catch (err) {
        finish(false, err?.code || err?.message || "socket_bind_failed");
      }
    });
  };

  const stop = async () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (socket && available) {
      announce(0);
    }
    available = false;
    started = false;
    if (socket) {
      const sock = socket;
      socket = null;
      await new Promise((resolve) => {
        try {
          sock.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  };

  const getStatus = () => ({
    enabled,
    available,
    fallbackReason,
    serviceType
  });

  return {
    start,
    stop,
    announce,
    browse,
    query: browse,
    getStatus
  };
}

