// Whisp invite links
//
// Link format:  <page>#room=<room_id>&k=<invite_secret>
//
// Everything sits in the #fragment on purpose: browsers never send the fragment to
// the server, never put it in the Referer header, and it doesn't show up in server
// access logs. The server only ever learns room_id when the guest opens the WebSocket.

import { generateInviteSecret } from './crypto.js';

const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 bytes as base64url, no padding

export function buildInviteLink(room_id, inviteSecret) {
  const base = window.location.origin + window.location.pathname;
  const fragment = new URLSearchParams({ room: room_id, k: inviteSecret });
  return `${base}#${fragment.toString()}`;
}

// Returns { room_id, inviteSecret } if this page was opened from an invite, otherwise null
export function readInviteFromUrl() {
  const hash = window.location.hash.slice(1);
  if (!hash) return null;

  const params = new URLSearchParams(hash);
  const room_id = params.get('room');
  const inviteSecret = params.get('k');

  if (!room_id || !inviteSecret) return null;
  if (!ROOM_ID_PATTERN.test(room_id) || !SECRET_PATTERN.test(inviteSecret)) {
    throw new Error('Invite link is malformed');
  }

  // Get the secret out of the address bar and history right away
  history.replaceState(null, '', window.location.pathname);
  return { room_id, inviteSecret };
}

export async function createInvite(createRoom) {
  const data = await createRoom();
  const inviteSecret = generateInviteSecret();
  return {
    room_id: data.room_id,
    inviteSecret,
    link: buildInviteLink(data.room_id, inviteSecret),
  };
}

export async function checkRoomExists(room_id) {
  const response = await fetch(`http://localhost:8000/api/rooms/${encodeURIComponent(room_id)}`);
  const data = await response.json();
  return data.exists;
}

export async function shareInviteLink(link) {
  // Native share sheet on phones, clipboard everywhere else
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Whisp chat', url: link });
      return 'shared';
    } catch (error) {
      if (error.name === 'AbortError') return 'cancelled';
    }
  }
  await navigator.clipboard.writeText(link);
  return 'copied';
}
