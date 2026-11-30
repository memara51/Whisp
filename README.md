# Whisp

Account-less, no-storage, end-to-end encrypted 1:1 chat. The server is only a relay.

## Running

```
cd backend && uvicorn main:app --port 8000
# serve frontend/ on http://localhost:5500 (e.g. VS Code Live Server)
python3 tests/test_backend.py      # needs the server running
node tests/test_crypto.mjs         # Node 20+
```

## Invite links

The host opens `test.html`, which creates a room and an invite link:

```
http://localhost:5500/frontend/test.html#room=<room_id>&k=<invite_secret>
```

- `room_id` comes from the server (`secrets.token_urlsafe()`, 256 bits).
- `invite_secret` is 32 random bytes made **in the browser**. It is in the `#fragment`,
  so the browser never sends it to the server or puts it in a Referer header.
- The guest page reads the fragment, then clears it from the address bar and history.
- A room takes 2 people max and is destroyed when either one leaves, so a link only
  works once. A room nobody ever connects to expires after 10 minutes.

## Key exchange

1. Each side generates an ECDH P-256 key pair (private key is non-extractable).
2. Public keys go through the server as `{type: "key"}`.
3. Both sides compute `ECDH(my_private, peer_public)` and run HKDF-SHA256 with
   `salt = invite_secret` and `info = "whisp-v1" || sorted(pubA, pubB)`, getting
   64 bytes: an AES-256-GCM key and an HMAC-SHA256 confirmation key.
4. Each side sends `{type: "confirm"}` = `HMAC(confirm_key, own_public_key)` and checks
   the peer's. Chat only unlocks once this passes.

**Why the invite secret matters:** without it, the server could swap both public keys
and sit in the middle. With it, the server can't derive the same HKDF output, so it
can't make a valid confirm tag and the connection is dropped. This assumes the link
itself was sent over a channel the server doesn't control.

A 30-digit safety code (hash of both public keys) is shown as an optional extra check.

## Messages

`{type: "msg", iv, ct, seq}` — AES-GCM with a fresh 96-bit random IV and
`AAD = "whisp-v1|<sender role>|<seq>"`. The receiver rejects any `seq` it has already
seen, and the role in the AAD stops the server from reflecting a message back to the
person who sent it.
