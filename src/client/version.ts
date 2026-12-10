// The API version of the contract this worker was built against (contracts/server-openapi.yaml `info.version`).
// The worker runs only against a server of the same major version and warns on a different minor (C4).
export const CONTRACT_API_VERSION = "1.0";

export type Compatibility = { ok: true; warning: string | null } | { ok: false; reason: string };

export function compareApiVersion(server: string, worker: string = CONTRACT_API_VERSION): Compatibility {
  const [serverMajor, serverMinor] = server.split(".");
  const [workerMajor, workerMinor] = worker.split(".");
  if (serverMajor !== workerMajor)
    return { ok: false, reason: `server API ${server} is not compatible with this worker (API ${worker}); install a matching ginkgo-worker` };
  if (serverMinor !== workerMinor) return { ok: true, warning: `server API ${server} differs from this worker's API ${worker} in the minor version` };
  return { ok: true, warning: null };
}
