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

import {
  createInvite,
  readInviteFromUrl,
  checkRoomExists,
  shareInviteLink,
} from './invite.js';

// HTML elements
const statusEl = document.getElementById('status');
const statusDotEl = document.getElementById('status-dot');
const welcomeEl = document.getElementById('welcome');
const createChatBtn = document.getElementById('create-chat-btn');
const inviteBox = document.getElementById('invite');
const inviteLinkEl = document.getElementById('invite-link');
const shareBtn = document.getElementById('share-btn');
const safetyEl = document.getElementById('safety-code');
const logEl = document.getElementById('log');
const form = document.getElementById('chat-form');
const input = document.getElementById('message');

// state: 'connecting' (default, pulsing blue), 'connected' (green),
// 'error' (red), or 'idle' (dim, nothing happening yet)
function setStatus(text, state = 'connecting') {
  statusEl.textContent = text;
  statusDotEl.classList.remove('connected', 'error', 'idle');
  if (state !== 'connecting') {
    statusDotEl.classList.add(state);
  }
}

function addLine(text, mine) {
  const line = document.createElement('div');
  line.dataset.sender = mine ? 'me' : 'them';
  line.textContent = text;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

// Create room through backend
async function createRoom() {
  const response = await fetch('http://localhost:8000/api/rooms', {
    method: 'POST',
  });

  if (!response.ok) {
    throw new Error(`Room creation failed (${response.status}).`);
  }

  const data = await response.json();
  console.log('got back', data);

  return data;
}

// Set up encrypted chat
async function setUP(invite = null) {
  let room_id;
  let inviteSecret;
  let role;

  if (invite != null) {
    // GUEST: opened invitation
    role = 'guest';
    room_id = invite.room_id;
    inviteSecret = invite.inviteSecret;

    if (!(await checkRoomExists(room_id))) {
      setStatus('This invite has expired or the chat already ended.', 'error');
      return;
    }
  } else {
    // HOST: create room and invitation
    role = 'host';

    const created = await createInvite(createRoom);

    room_id = created.room_id;
    inviteSecret = created.inviteSecret;

    inviteLinkEl.value = created.link;
    inviteBox.hidden = false;

    shareBtn.onclick = async () => {
      try {
        const result = await shareInviteLink(created.link);

        if (result !== 'cancelled') {
          setStatus(`Invite link ${result}. Waiting for them to join...`);
        }
      } catch (error) {
        console.error(error);
        setStatus('Could not copy or share the invite link.', 'error');
      }
    };
  }

  const peerRole = role === 'host' ? 'guest' : 'host';

  console.log('Room ID:', room_id, 'role:', role);

  document.title = 'Whisp';

  // Generate ECDH key pair
  let KeyPair = await generateECDHKeyPair();
  let myPublic = await exportPublicKey(KeyPair.publicKey);
  let session = null;
  let peerPublic = null;
  let verified = false;
  let sendSeq = 0;
  let lastRecvSeq = -1;

  // WebSocket connection
  const socket = new WebSocket(`ws://127.0.0.1:8000/ws/${room_id}`);

  function send(envelope) {
    if (socket.readyState !== WebSocket.OPEN) {
      throw new Error('The chat connection is not open.');
    }

    socket.send(JSON.stringify(envelope));
  }

  socket.onopen = () => {
    setStatus(
      role === 'host'
        ? 'Share the invite link to start.'
        : 'Connecting securely.',
    );

    send({
      type: 'key',
      payload: myPublic,
    });
  };

  let messageQueue = Promise.resolve();

  socket.onmessage = (event) => {
    messageQueue = messageQueue
      .then(async () => {
        let envelope;

        try {
          envelope = JSON.parse(event.data);
        } catch {
          return;
        }

        try {
          if (envelope.type === 'key') {
            if (peerPublic !== null) return;

            peerPublic = envelope.payload;

            // Derive shared encryption keys
            session = await deriveSessionKeys(
              KeyPair.privateKey,
              myPublic,
              peerPublic,
              inviteSecret,
            );

            // Host sends its public key again
            // so the late-joining guest receives it.

            if (role === 'host') {
              send({
                type: 'key',
                payload: myPublic,
              });
            }

            // Send key confirmation
            send({
              type: 'confirm',
              payload: await makeConfirmTag(session.confirmKey, myPublic),
            });

            // Generate optional safety code (shown once the connection
            // is actually verified, just below)
            safetyEl.textContent = await safetyCode(myPublic, peerPublic);
          } else if (envelope.type === 'confirm') {
            if (!session || verified) return;

            const ok = await verifyConfirmTag(
              session.confirmKey,
              peerPublic,
              envelope.payload,
            );

            if (!ok) {
              setStatus(
                'Key check FAILED - someone may be tampering with this connection. Closing.',
                'error',
              );

              socket.close(1000, 'Key confirmation failed');

              return;
            }

            // Connection verified
            verified = true;

            inviteBox.hidden = true;
            form.hidden = false;
            logEl.hidden = false;
            safetyEl.parentElement.hidden = false;

            setStatus('Secure connection established.', 'connected');
          } else if (envelope.type === 'msg') {
            if (!verified) return;

            // Prevent replayed messages
            if (
              !Number.isInteger(envelope.seq) ||
              envelope.seq <= lastRecvSeq
            ) {
              return;
            }

            const text = await decryptMessage(
              session.aesKey,
              envelope,
              peerRole,
            );

            lastRecvSeq = envelope.seq;

            addLine(text, false);
          }
        } catch (error) {
          console.error(error);

          setStatus(
            'Could not process a message from the other side.',
            'error',
          );
        }
      })
      .catch((error) => {
        console.error('Incoming message handler failed:', error);

        setStatus('Could not process a message from the other side.', 'error');
      });
  };

  // Handle disconnection
  socket.onclose = (event) => {
    // Destroy session key references
    session = null;
    verified = false;
    KeyPair = null;
    myPublic = null;
    peerPublic = null;
    inviteSecret = null;

    // Clear conversation
    logEl.replaceChildren();
    input.value = '';
    inviteLinkEl.value = '';

    // Hide chat elements
    form.hidden = true;
    inviteBox.hidden = true;
    logEl.hidden = true;
    safetyEl.parentElement.hidden = true;
    safetyEl.textContent = '-';

    // Return to welcome page
    setStatus('Chat ended. Create a new secure chat.', 'idle');
    welcomeEl.hidden = false;
    createChatBtn.disabled = false;

    document.title = 'Whisp | Private Messaging';
  };

  // Send encrypted messages
  form.onsubmit = async (event) => {
    event.preventDefault();

    const text = input.value.trim();

    if (!text || !verified) return;

    try {
      send({
        type: 'msg',
        ...(await encryptMessage(session.aesKey, text, role, sendSeq++)),
      });

      addLine(text, true);

      input.value = '';
    } catch (error) {
      console.error(error);

      setStatus('Could not send the message.', 'error');
    }
  };
}

// Hide chat elements initially
inviteBox.hidden = true;
form.hidden = true;
logEl.hidden = true;
safetyEl.parentElement.hidden = true;

// Read invitation exactly once
let startingInvite = null;
let inviteReadFailed = false;

try {
  startingInvite = readInviteFromUrl();
} catch (error) {
  inviteReadFailed = true;

  setStatus(error.message, 'error');
}

// Decide whether visitor is host or guest
if (inviteReadFailed) {
  welcomeEl.hidden = false;
  createChatBtn.disabled = true;
} else if (startingInvite !== null) {
  // GUEST: automatically join invitation
  welcomeEl.hidden = true;

  setUP(startingInvite).catch((error) => {
    console.error(error);

    setStatus(error.message || 'Could not join this chat.', 'error');

    welcomeEl.hidden = false;
    createChatBtn.disabled = false;
  });
} else {
  // NEW VISITOR: show welcome page
  setStatus('Ready to create a secure chat.', 'idle');

  createChatBtn.addEventListener('click', async () => {
    createChatBtn.disabled = true;
    welcomeEl.hidden = true;

    setStatus('Creating your secure chat...');

    try {
      await setUP();
    } catch (error) {
      console.error(error);

      setStatus('Could not create the chat. Please try again.', 'error');

      welcomeEl.hidden = false;
      createChatBtn.disabled = false;
    }
  });
}
