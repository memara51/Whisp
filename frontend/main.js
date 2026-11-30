import {
  generateECDHKeyPair,
  exportPublicKey,
  deriveSessionKeys,
  makeConfirmTag,
  verifyConfirmTag,
  safetyCode,
  encryptMessage,
  decryptMessage,
} from './crypto.js';
import { createInvite, readInviteFromUrl, checkRoomExists, shareInviteLink } from './invite.js';

const statusEl = document.getElementById('status');
const inviteBox = document.getElementById('invite');
const inviteLinkEl = document.getElementById('invite-link');
const shareBtn = document.getElementById('share-btn');
const safetyEl = document.getElementById('safety-code');
const logEl = document.getElementById('log');
const form = document.getElementById('chat-form');
const input = document.getElementById('message');

function setStatus(text) {
  statusEl.textContent = text;
}

function addLine(who, text) {
  const line = document.createElement('div');
  line.textContent = `${who}: ${text}`; // textContent, never innerHTML
  logEl.appendChild(line);
}

async function createRoom() {
  const response = await fetch('http://localhost:8000/api/rooms', {
    method: 'POST',
  });
  const data = await response.json();
  console.log('got back', data);
  return data;
}

async function setUP() {
  let room_id;
  let inviteSecret;
  let role;

  let invite;
  try {
    invite = readInviteFromUrl();
  } catch (error) {
    setStatus(error.message);
    return;
  }

  if (invite != null) {
    // Guest: opened someone's invite link
    role = 'guest';
    room_id = invite.room_id;
    inviteSecret = invite.inviteSecret;
    if (!(await checkRoomExists(room_id))) {
      setStatus('This invite has expired or the chat already ended.');
      return;
    }
  } else {
    // Host: make a room and an invite link
    role = 'host';
    const created = await createInvite(createRoom);
    room_id = created.room_id;
    inviteSecret = created.inviteSecret;
    inviteLinkEl.value = created.link;
    inviteBox.hidden = false;
    shareBtn.onclick = async () => {
      const result = await shareInviteLink(created.link);
      if (result !== 'cancelled') setStatus(`Invite link ${result}. Waiting for them to join...`);
    };
  }

  const peerRole = role === 'host' ? 'guest' : 'host';
  console.log('Room ID:', room_id, 'role:', role);
  document.title = 'Whisp';

  const KeyPair = await generateECDHKeyPair();
  const myPublic = await exportPublicKey(KeyPair.publicKey);

  let session = null; // { aesKey, confirmKey } once derived
  let peerPublic = null;
  let verified = false;
  let sendSeq = 0;
  let lastRecvSeq = -1;

  const socket = new WebSocket(`ws://127.0.0.1:8000/ws/${room_id}`);

  function send(envelope) {
    socket.send(JSON.stringify(envelope));
  }

  socket.onopen = async () => {
    setStatus(role === 'host' ? 'Share the invite link to start.' : 'Connecting securely...');
    send({ type: 'key', payload: myPublic });
  };

  socket.onmessage = async (event) => {
    let envelope;
    try {
      envelope = JSON.parse(event.data);
    } catch {
      return;
    }

    try {
      if (envelope.type === 'key') {
        if (peerPublic !== null) return; // only accept one key per session
        peerPublic = envelope.payload;
        session = await deriveSessionKeys(KeyPair.privateKey, myPublic, peerPublic, inviteSecret);

        // Host joined first, so the guest's key arrives after the host already sent its
        // own. Re-send ours so a late joiner always gets it.
        if (role === 'host') send({ type: 'key', payload: myPublic });

        send({ type: 'confirm', payload: await makeConfirmTag(session.confirmKey, myPublic) });
        safetyEl.textContent = await safetyCode(myPublic, peerPublic);
      } else if (envelope.type === 'confirm') {
        if (!session || verified) return;
        const ok = await verifyConfirmTag(session.confirmKey, peerPublic, envelope.payload);
        if (!ok) {
          setStatus('Key check FAILED - someone may be tampering with this connection. Closing.');
          socket.close(1000, 'Key confirmation failed');
          return;
        }
        verified = true;
        inviteBox.hidden = true;
        form.hidden = false;
        setStatus('Secure connection established.');
      } else if (envelope.type === 'msg') {
        if (!verified) return;
        if (!Number.isInteger(envelope.seq) || envelope.seq <= lastRecvSeq) return; // replay
        const text = await decryptMessage(session.aesKey, envelope, peerRole);
        lastRecvSeq = envelope.seq;
        addLine('Them', text);
      }
    } catch (error) {
      console.error(error);
      setStatus('Could not process a message from the other side.');
    }
  };

  socket.onclose = (event) => {
    session = null;
    verified = false;
    form.hidden = true;
    setStatus(event.reason || 'Chat ended.');
  };

  form.onsubmit = async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || !verified) return;
    send({ type: 'msg', ...(await encryptMessage(session.aesKey, text, role, sendSeq++)) });
    addLine('You', text);
    input.value = '';
  };
}

setUP();
