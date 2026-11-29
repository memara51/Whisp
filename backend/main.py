from fastapi import FastAPI
from rooms import rooms
from rooms import create_room as new_room, room_is_open, mark_joined, destroy_room
from fastapi import WebSocket, WebSocketDisconnect
app=FastAPI()
from fastapi.middleware.cors import CORSMiddleware

# The server is only a relay. It never sees the invite secret or any keys
# besides public ones, so anything bigger than this isn't a real Whisp message.
MAX_MESSAGE_BYTES=16384

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5500"],
    allow_methods=["*"],
    allow_headers=["*"],
)
@app.get("/")
async def root():
    return {"message":"Hello World!" }


@app.get("/status")
async def status():
    return "Whisp server is running"


@app.post("/api/rooms")
async def create_room():
    room_id=new_room()
    return {"room_id":room_id}


@app.websocket("/ws/{room_id}")
async def websocket_endpoint(websocket: WebSocket, room_id: str):

    if room_is_open(room_id):

        if len(rooms[room_id]) < 2:
            await websocket.accept()

            rooms[room_id].append(websocket)
            mark_joined(room_id)

            try:
                while True:
                    data = await websocket.receive_text()

                    if len(data.encode()) > MAX_MESSAGE_BYTES:
                        await websocket.close(
                            code=1009,
                            reason="Message too large"
                        )
                        raise WebSocketDisconnect()

                    for connection in rooms.get(room_id, []):
                        if connection is websocket:
                            continue
                        await connection.send_text(data)

            except WebSocketDisconnect:
                print("Client disconnected")

                connections = destroy_room(room_id)

                for connection in connections:
                    if connection is not websocket:
                        await connection.close(
                            code=1000,
                            reason="Chat session ended"
                        )

        else:
            await websocket.close(
                code=1008,
                reason="Maximum users reached"
            )

    else:
        await websocket.close(
            code=1008,
            reason="Room does not exist"
        )

@app.get("/api/rooms/{room_id}")
async def check_room(room_id: str):
    return {"exists": room_is_open(room_id)}
