import "dotenv/config";
import { createVerifierGateway } from "../vendor/verifier-gateway.js";

const PORT = Number(process.env.VERIFIER_GATEWAY_PORT || 3001);
const app = createVerifierGateway();

app.listen(PORT, () => {
  console.log(`🛡️  Verifier Gateway running on http://127.0.0.1:${PORT}`);
});
