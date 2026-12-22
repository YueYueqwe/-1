import socket, struct, sys

def pkt(rid, typ, body):
    payload = struct.pack('<ii', rid, typ) + body.encode('utf-8') + b'\x00\x00'
    return struct.pack('<i', len(payload)) + payload

def recv(s):
    ln = struct.unpack('<i', s.recv(4))[0]
    data = b''
    while len(data) < ln:
        data += s.recv(ln - len(data))
    rid, typ = struct.unpack('<ii', data[:8])
    return rid, typ, data[8:-2].decode('utf-8', 'ignore')

s = socket.create_connection(('127.0.0.1', 25575), timeout=10)
s.sendall(pkt(1, 3, 'SyipRcon2026'))
print('auth:', recv(s))
for i, cmd in enumerate(sys.argv[1:], start=2):
    s.sendall(pkt(i, 2, cmd))
    print(cmd, '->', recv(s)[2])
s.close()
