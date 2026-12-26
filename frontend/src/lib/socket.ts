
import { io, type Socket } from 'socket.io-client';

const WS_BASE = (
  (import.meta.env.VITE_WS_URL as string | undefined) ||
  (import.meta.env.VITE_API_URL as string | undefined) ||
  'https://krikbuzz-live-backend-np9h.onrender.com'
).replace(/\/+$/, '');

export function createMatchSocket(matchId = 'demo'): Socket {
  return io(WS_BASE, {
    query: { matchId },
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 600,
    reconnectionDelayMax: 4000,
    timeout: 10000,
  });
}
