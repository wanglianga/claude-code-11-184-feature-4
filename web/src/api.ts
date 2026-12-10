export interface User {
  id: string;
  username: string;
  role: 'actor' | 'judge';
  displayName: string;
}

export interface Role {
  key: string;
  name: string;
  description: string;
  prompts: [number, string][];
}

export interface SpriteMeta {
  interval: number;
  cols: number;
  rows: number;
  perSheet: number;
  w: number;
  h: number;
  sheets: number;
  urlPattern: string;
}

export interface Submission {
  id: string;
  roleKey: string;
  roleName: string;
  version: number;
  status: 'processing' | 'ready' | 'withdrawn' | 'failed';
  durationSec: number | null;
  originalBytes: number | null;
  createdAt: string;
  actor: { username: string; displayName: string };
  commentCount?: number;
  hlsUrl: string | null;
  originalUrl: string | null;
  sprites: SpriteMeta | null;
}

export interface CommentItem {
  id: string;
  submissionId: string;
  timeSec: number;
  frameTimeSec: number | null;
  text: string;
  frameUrl: string;
  createdAt: string;
  judge: { username?: string; displayName: string };
  roleName?: string;
  version?: number;
  actorName?: string;
}

export interface Invitation {
  id: string;
  message: string;
  created_at: string;
  role_name: string;
  version: number;
  judge?: { displayName: string };
  actor_name?: string;
}

export type FeedbackClipStatus = 'approved' | 'withdrawn' | 'replaced' | 'controlled';
export type FeedbackPacketStatus = 'draft' | 'approved' | 'superseded';

export interface FeedbackClip {
  id: string;
  packetId: string;
  title: string;
  clipNo: number;
  note: string;
  compliant: boolean;
  status: FeedbackClipStatus;
  linkUrl: string | null;
  linkTimeSec: number | null;
  sourceSubmissionId: string | null;
  replacedByClipId: string | null;
  mediaUrl: string | null;
  viewerRole: 'actor' | 'judge';
}

export interface FeedbackPacket {
  id: string;
  status: FeedbackPacketStatus;
  note: string;
  createdAt: string;
  approvedAt: string | null;
  replacesPacketId: string | null;
  actor: { id: string; username: string; displayName: string };
  clips: FeedbackClip[];
}

export interface PlayInfo {
  submissionId: string;
  hlsUrl: string;
  durationSec: number | null;
  timeSec: number;
}

async function request(path: string, init?: RequestInit) {
  const res = await fetch(path, { credentials: 'same-origin', ...init });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `请求失败 ${res.status}`);
  }
  return res.json();
}

export const api = {
  get: (path: string) => request(path),
  post: (path: string, body?: unknown) =>
    request(path, {
      method: 'POST',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  postForm: (path: string, form: FormData) =>
    request(path, { method: 'POST', body: form }),
};
