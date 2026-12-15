// Customer intent is independent of outcome. A conversation contributes at most
// once to each topic; never infer demand from the bot's menu or disclaimers.
export const topics: readonly [string, RegExp][] = [
  ['申请流程 / 条件', /pr[eé]stamos?|cr[eé]ditos?|solicit|requisitos?|inscrib|registr|\bloan\b|\bapply\b|贷款|借款|申请|条件|注册/i],
  ['额度 / 费用 / 期限', /monto|cupo|cu[aá]nto (?:me )?prestan|inter[eé]s|costos?|tasas?|plazos?|\bmeses\b|\bpesos\b|mill[oó]n|\$\s*\d|\d[.,]\d{3}\b|amount|limit|interest|额度|利率|费用|期限/i],
  ['还款 / 支付', /\b(?:pag(?:ar|o|os|u[eé])|cuotas?|vencimiento|abonos?|repay\w*|payment)(?!\p{L})|还款|支付|分期/iu],
  ['拍照 / 人脸验证', /foto|rostro|verificaci[oó]n facial|reconocimiento|prueba de vida|c[aá]mara|selfie|photo|拍照|人脸|活体/i],
  ['登录 / 账户', /iniciar sesi[oó]n|entrar|ingresar|acceder|correo|contrase[ñn]a|mi cuenta|log ?in|sign in|登录|账号|密码|邮箱/i],
  ['收款 / 放款', /desembolso|cuenta bancaria|nequi|nekis|neqyi|davi(?:d)? ?plata|recibir (?:el )?dinero|收款|到账|放款/i],
  ['审核 / 进度', /estado de (?:mi|la|el)|c[oó]mo va (?:mi|la|el)|aprueba|aprob|reportad|falta para terminar|approval|status|审核|进度|审批/i],
  ['人工 / 投诉', /asesor|agente|humano|reclam|pqrs|queja|human agent|complaint|人工|投诉/i],
  ['入口 / 联系方式', /\blink\b|enlace|portal|contacto|p[aá]gina|tel[eé]fono|入口|链接|联系方式/i],
];
export const thanks = /\b(?:gracias|thanks|thank you)\b|谢谢|感谢/i;
// Only a standalone confirmation can refer to an unspecified prior obstacle.
// A question or a phrase like “el enlace ya funciona” must not clear a login failure.
const confirmed = /^(?:[¡!\s]*)(?:ya (?:se )?(?:solucion[oó]|resolvi[oó]|funciona)|problema (?:resuelto|solucionado)|it works now|problem solved|已(?:经)?解决了?|问题解决了|恢复正常)(?:[\s,，!！。.]+(?:muchas gracias|gracias|thanks|谢谢))?[\s!！。.]*$/i;

// A topic is not an incident. Each rule needs a specific signal in a message,
// not just a mention of a product, account, payment or verification step.
const obstacles = [
  {
    title: '拍照或人脸验证失败',
    pattern: /no (?:puedo|logro|pasa|toma|me deja|me puedo)\b[^.!?\n]{0,45}\b(?:foto|rostro|verificaci[oó]n facial|prueba de vida)\b|(?:verificaci[oó]n facial|reconocimiento(?: facial)?|c[aá]mara|foto) (?:no (?:se complet[oó]|funciona|carga|pasa)|falla\b)/i,
    resolved: /ya (?:pude (?:tomar(?:me)? (?:la )?foto|verificarme)|pas[eé] la verificaci[oó]n|complet[eé] la verificaci[oó]n)|(?:foto|verificaci[oó]n facial) (?:exitosa|completada)|(?:拍照|人脸验证)(?:已)?成功/i,
    action: '按失败步骤复现拍照流程，核对相机权限、网络和错误提示。',
  },
  {
    title: '注册或入口异常',
    pattern: /no (?:puedo|logro|me deja) (?:registrarme|inscribirme|abrir el (?:link|enlace))|(?:link|enlace) no (?:funciona|abre|carga)/i,
    resolved: /ya (?:me registr[eé]|pude registrarme|pude abrir el (?:link|enlace))|(?:link|enlace) ya (?:funciona|abre)|注册成功/i,
    action: '测试客户使用的入口，检查链接和注册步骤。',
  },
  {
    title: '客户表示缺少收款账户',
    pattern: /no (?:manejo|tengo|cuento con) (?:una? )?(?:cuenta bancaria|nequi|davi ?plata|cuenta ni nequi)/i,
    resolved: /ya (?:tengo|abr[ií]) (?:una? )?(?:cuenta bancaria|nequi|davi ?plata)/i,
    action: '核对可用收款方式，在申请前说明账户要求。',
  },
  {
    title: '支付或还款遇阻',
    pattern: /no (?:puedo|logro|me deja) (?:pagar|hacer el pago|realizar el pago)|(?:mi pago|el pago) (?:no (?:aparece|se refleja|pas[oó])|fall[oó])/i,
    resolved: /ya (?:pagu[eé]|pude pagar|se reflej[oó] (?:mi |el )?pago)|(?:支付|还款)(?:已)?成功/i,
    action: '核对支付渠道、到账时间和失败提示。',
  },
  {
    title: '登录失败',
    pattern: /no (?:puedo|logro|me deja) (?:entrar|ingresar|acceder|iniciar sesi[oó]n)\b|no (?:acepta|encuentran?|reconoce) mi correo|(?:无法登录|登录失败)/i,
    resolved: /\bya (?:ingres[eé]|entr[eé]|pude (?:entrar|ingresar|acceder))(?!\p{L})|登录成功|可以登录了/iu,
    action: '复核登录错误和账号恢复路径，确认客户是否需要人工协助。',
  },
] as const;
export type Obstacle = (typeof obstacles)[number];

export function updateObstacles(text: string, pending: Map<Obstacle, string>, resolved: Set<Obstacle>) {
  if (pending.size === 1 && confirmed.test(text)) {
    resolved.add(pending.keys().next().value!);
    pending.clear();
    return;
  }
  for (const rule of obstacles) {
    const match = rule.pattern.exec(text);
    if (match) {
      pending.set(rule, match[0]);
      resolved.delete(rule);
    }
    if (!pending.has(rule)) continue;
    const after = match ? text.slice(match.index + match[0].length) : text;
    if (rule.resolved.test(after) && !/[¿?？]/.test(after)) {
      pending.delete(rule);
      resolved.add(rule);
    }
  }
}

export const longReply = 'AI 回复超过 800 字符';
export const fallbackReply = '英文异常降级';
export const handoff = /(?:quiero|necesito|puedo|quisiera|uisiera|deseo)\b[^.!?\n]{0,36}\b(?:asesor[a]?|agente|humano)\b|\b(?:asesor|agente) (?:por favor|humano)\b/i;
export const mismatch = /(?:supera|por encima de)\s+(?:(?:el|del|la)\s+)?(?:monto m[aá]ximo|rango (?:de (?:capital|referencia)|permitido)|tope (?:de capital|publicado))|plazo de \d+ (?:meses|d[ií]as) no (?:hace parte|est[aá] disponible)/i;
export const fallback = /sorry,? i['’]m unable to reply(?: right now)?/i;
export const uncertain = /no estoy segur[oa]\b|no (?:puedo|podr[ií]a) confirmar(?:te)?\b/i;
// An amount in a worked example is not a maximum. Compare explicit limits only.
export const ceiling = /(?:\b(?:monto m[aá]ximo|capital m[aá]ximo|m[aá]ximo|tope|l[ií]mite superior)\s*(?:(?:es|de|es de|:|hasta)\s*){0,2}|\brango\b[^\d.!?\n]{0,45}\d[\d.,]*\s*(?:cop\s*)?(?:a|hasta|–|-)\s*)(?:cop\s*)?\$?\s*(\d{1,3}(?:[.,]\d{3})+|\d{4,})\b/i;
