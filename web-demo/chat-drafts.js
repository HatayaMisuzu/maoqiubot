import { state, upload } from './lib.js';

const drafts = new Map();
const uploads = new WeakMap();
// Thumbnail object URLs belong to a draft, rather than to an individual
// composer render. This lets redraws reuse URLs and gives every draft a
// deterministic disposal point when its files leave the draft or the
// composer is torn down.
const thumbnailUrls = new Map();
let mountedThumbnailDraft = null;
export function revokeThumbnail(draft, file) {
  const urls = thumbnailUrls.get(draft);
  const url = urls?.get(file);
  if (!url) return;
  URL.revokeObjectURL(url);
  urls.delete(file);
  if (!urls.size) thumbnailUrls.delete(draft);
}
export function disposeThumbnails(draft) {
  const urls = thumbnailUrls.get(draft);
  if (!urls) return;
  for (const value of urls.values()) URL.revokeObjectURL(value);
  thumbnailUrls.delete(draft);
}
const draftKeyFor = (instanceId, projectId) => 'new:' + JSON.stringify([instanceId || 'main', projectId || null]);
export const draftKey = () => state.thread || draftKeyFor(state.instance || 'main', state.project || '');
export const getDraftByKey = key => {
  if (!drafts.has(key)) drafts.set(key, { text: '', files: [], refs: [], modelId: null });
  return drafts.get(key);
};
export const currentDraft = () => getDraftByKey(draftKey());

export function chatTarget() {
  const thread = state.snapshot?.thread;
  if (state.view !== 'chat' || (state.thread ? thread?.id !== state.thread : !state.draft)) return null;
  const key = draftKey();
  return {
    hash: location.hash,
    revision: state.routeRevision,
    key,
    draft: getDraftByKey(key),
    id: thread?.id || null,
    instanceId: thread?.instanceId || state.instance,
    projectId: thread ? thread.projectId || null : state.project || null
  };
}

export function atTarget(target) {
  return (
    state.view === 'chat' &&
    state.routeRevision === target.revision &&
    location.hash === target.hash &&
    draftKey() === target.key &&
    (!target.id || state.snapshot?.thread?.id === target.id)
  );
}

export async function uploadedId(file, projectId) {
  if (!uploads.has(file)) uploads.set(file, new Map());
  const scopes = uploads.get(file);
  if (!scopes.has(projectId)) scopes.set(projectId, { requestId: crypto.randomUUID() });
  const entry = scopes.get(projectId);
  if (!entry.id) entry.id = (await upload(file, projectId, entry.requestId)).id;
  return entry.id;
}

export function mountDraftThumbnails(draft) {
  if (mountedThumbnailDraft && mountedThumbnailDraft !== draft) disposeThumbnails(mountedThumbnailDraft);
  mountedThumbnailDraft = draft;
}

export function draftThumbnail(draft, file) {
  if (!thumbnailUrls.has(draft)) thumbnailUrls.set(draft, new Map());
  const urls = thumbnailUrls.get(draft);
  if (!urls.has(file)) urls.set(file, URL.createObjectURL(file));
  return urls.get(file);
}

export function moveDraft(key, id, draft) {
  if (draft && drafts.get(key) === draft && !draft.sending) {
    drafts.set(id, draft);
    drafts.delete(key);
  }
}

export function discardEmptyDraft(key, draft) {
  if (drafts.get(key) !== draft || draft.text || draft.files.length || draft.refs.length || draft.modelId) return false;
  disposeThumbnails(draft);
  drafts.delete(key);
  return true;
}
