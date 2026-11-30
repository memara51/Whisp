import secrets
import time

rooms:dict={}

# room_id -> time the room was created, only while nobody has joined yet
pending_rooms:dict={}

# An invite link stops working if nobody uses it within this many seconds
INVITE_TTL_SECONDS=600

def generate_room_id():
    room_id = secrets.token_urlsafe()

    while room_id in rooms:
        room_id = secrets.token_urlsafe()

    return room_id


def create_room():
    remove_expired_rooms()
    room_id=generate_room_id()
    rooms[room_id]=[]
    pending_rooms[room_id]=time.monotonic()
    return room_id


def remove_expired_rooms():
    now=time.monotonic()
    for room_id, created in list(pending_rooms.items()):
        if now - created > INVITE_TTL_SECONDS and not rooms.get(room_id):
            rooms.pop(room_id, None)
            pending_rooms.pop(room_id, None)


def room_is_open(room_id):
    remove_expired_rooms()
    return room_id in rooms


def mark_joined(room_id):
    # Once someone is in the room it lives as long as the connection does
    pending_rooms.pop(room_id, None)


def destroy_room(room_id):
    pending_rooms.pop(room_id, None)
    return rooms.pop(room_id, [])
