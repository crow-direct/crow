export const BUILD_SCHEMA = 'crow.build/1';
const COMMIT = /^[0-9a-f]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function buildInfo({ worker, commit, metadata }) {
  const c = typeof commit === 'string' ? commit.trim().toLowerCase() : '';
  const id = typeof metadata?.id === 'string' ? metadata.id.toLowerCase() : '';
  const at = typeof metadata?.timestamp === 'string' && metadata.timestamp !== '' ? new Date(metadata.timestamp) : null;
  return {
    schema: BUILD_SCHEMA,
    worker,
    commit: COMMIT.test(c) ? c : null,
    deployedAt: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
    versionId: UUID.test(id) ? id : null,
  };
}

export function buildResponse(info, method = 'GET') {
  return new Response(method === 'HEAD' ? null : `${JSON.stringify(info, null, 2)}\n`, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
  });
}

export const isBuildRead = (request, path) => (request.method === 'GET' || request.method === 'HEAD') && new URL(request.url).pathname === path;
