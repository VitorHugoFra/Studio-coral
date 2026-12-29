/**
 * Conferência da configuração antes de subir: sem senha e chave próprias, ninguém entra no ar.
 *
 *  • Faltando ADMIN_PASSWORD ou SESSION_SECRET: não sobe, em ambiente nenhum (o código não tem valor padrão).
 *  • Valor conhecido (já esteve no código ou no .env.example) ou fraco: no ar, não sobe; na máquina local, só avisa.
 */
const KNOWN_PASSWORDS = new Set(['coral123']);
const KNOWN_SECRETS = new Set(['studio-coral-dev-secret', 'troque-esta-chave-por-uma-frase-longa-e-aleatoria']);
const MIN_PASSWORD = 8;
const MIN_SECRET = 32;

const isHttps = (config) => /^https:/i.test(String(config.publicUrl || ''));

/** O sistema está no ar (e não só na máquina de quem desenvolve)? NODE_ENV=production ou PUBLIC_URL fora do localhost. */
function isExposed(config) {
  if (config.production) return true;
  try {
    const { hostname } = new URL(config.publicUrl);
    return !(hostname === 'localhost' || hostname.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(hostname) || hostname === '[::1]');
  } catch {
    return true;
  }
}

/** Devolve { errors, warnings }: com algum erro, o servidor não deve subir. */
function checkConfig(config) {
  const password = String(config.admin?.password || '');
  const secret = String(config.sessionSecret || '');
  const missing = [];
  const weak = [];
  if (!password) missing.push('Defina ADMIN_PASSWORD no .env (a senha da agência).');
  else if (KNOWN_PASSWORDS.has(password)) weak.push('ADMIN_PASSWORD é a senha de exemplo, que é pública.');
  else if (password.length < MIN_PASSWORD) weak.push(`ADMIN_PASSWORD tem menos de ${MIN_PASSWORD} caracteres.`);
  if (!secret) missing.push('Defina SESSION_SECRET no .env (uma chave longa e aleatória).');
  else if (KNOWN_SECRETS.has(secret)) weak.push('SESSION_SECRET é a chave de exemplo, que é pública: com ela, qualquer um cria uma sessão da agência.');
  else if (secret.length < MIN_SECRET) weak.push(`SESSION_SECRET tem menos de ${MIN_SECRET} caracteres.`);

  const exposed = isExposed(config);
  const warnings = exposed ? [] : weak;
  if (exposed) {
    if (!isHttps(config)) warnings.push('PUBLIC_URL sem https: a sessão e as senhas trafegam abertas.');
    if (config.trustProxy === undefined) warnings.push('TRUST_PROXY não definida: só um proxy na própria máquina é reconhecido. Com proxy em outra máquina, todos parecem o mesmo IP e o limite de tentativas vale para todos juntos.');
    if (!config.messaging?.whatsappCloud?.appSecret) warnings.push('WA_CLOUD_APP_SECRET não definida: o webhook do WhatsApp (API Oficial) recusa tudo.');
  }
  return { errors: exposed ? [...missing, ...weak] : missing, warnings };
}

/** Lança um erro com a explicação se a configuração não puder ir ao ar; registra os avisos. */
function assertConfig(config, logger = console) {
  const { errors, warnings } = checkConfig(config);
  if (errors.length) {
    throw new Error(`configuração insegura.\n${errors.map((e) => `  • ${e}`).join('\n')}\n  Para gerar uma chave: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`);
  }
  warnings.forEach((w) => logger.warn(`⚠ ${w}`));
}

module.exports = { checkConfig, assertConfig, isExposed, isHttps };
