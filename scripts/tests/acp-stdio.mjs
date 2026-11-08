// Development-only stdio entry. Production startup remains `z-cli acp`.
import { runAcpAgent } from '../../packages/acp/dist/index.js';
await runAcpAgent();
