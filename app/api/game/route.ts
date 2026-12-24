import { env } from 'cloudflare:workers';
import { handleGameRequest } from '../../../lib/game-api';

export function POST(request: Request): Promise<Response> {
  return handleGameRequest(request, env.DB);
}
