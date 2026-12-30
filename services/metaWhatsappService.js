const crypto = require('crypto');
const dbService = require('./dbService');

/**
 * Serviço Oficial da Meta WhatsApp Business Cloud API
 * Baseado na arquitetura de integração oficial (Graph API v24.0+, HMAC-SHA256, Coexistência e Download de Mídias)
 */
class MetaWhatsAppService {
  constructor() {
    this.webhookLogs = [];
  }

  recordWebhookLog(entry = {}) {
    const rawText = entry.texto !== undefined && entry.texto !== null ? String(entry.texto) : '';
    const item = {
      id: 'wlog_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      timestamp: new Date().toISOString(),
      direcao: entry.direcao === 'outbound' ? 'outbound' : 'inbound',
      origem: entry.origem || 'desconhecido',
      endpoint: entry.endpoint || '',
      status: entry.status || 'recebido',
      motivo: entry.motivo || '',
      from: entry.from || '',
      contactName: entry.contactName || '',
      phoneNumberId: entry.phoneNumberId || '',
      messageId: entry.messageId || '',
      type: entry.type || '',
      texto: rawText.length > 200 ? rawText.slice(0, 200) + '…' : rawText,
      projectSlug: entry.projectSlug || '',
      httpStatus: entry.httpStatus !== undefined ? entry.httpStatus : null
    };
    this.webhookLogs.unshift(item);
    if (this.webhookLogs.length > 100) {
      this.webhookLogs.length = 100;
    }
    return item;
  }

  getWebhookLogs(limit = 80) {
    return this.webhookLogs.slice(0, limit);
  }

  clearWebhookLogs() {
    this.webhookLogs = [];
  }

  /**
   * Obtém credenciais ativas da Meta (prioriza configuração salva no sistema com fallback para .env)
   */
  getMetaConfig() {
    const cfg = dbService.getConfig ? dbService.getConfig() : {};
    return {
      verifyToken:
        cfg.metaVerifyToken ||
        process.env.META_VERIFY_TOKEN ||
        'nardelli_meta_verify_2026',
      accessToken:
        cfg.metaAccessToken ||
        process.env.META_ACCESS_TOKEN ||
        '',
      phoneNumberId:
        cfg.metaPhoneNumberId ||
        process.env.META_PHONE_NUMBER_ID ||
        '',
      appSecret:
        cfg.metaAppSecret ||
        process.env.META_APP_SECRET ||
        '',
      apiVersion:
        cfg.metaApiVersion ||
        process.env.META_API_VERSION ||
        'v24.0',
      appId:
        cfg.metaAppId ||
        process.env.META_APP_ID ||
        process.env.NEXT_PUBLIC_META_APP_ID ||
        '',
      configId:
        cfg.metaConfigId ||
        process.env.META_CONFIG_ID ||
        process.env.NEXT_PUBLIC_META_CONFIG_ID ||
        '',
      wabaId:
        cfg.metaWabaId ||
        process.env.META_WABA_ID ||
        '',
      businessId:
        cfg.metaBusinessId ||
        process.env.META_BUSINESS_ID ||
        ''
    };
  }

  getHubConfig() {
    const cfg = dbService.getConfig ? dbService.getConfig() : {};
    const hubUrl = String(cfg.automatasHubUrl || 'https://api.automatas.tech')
      .trim()
      .replace(/\/+$/, '');
    const siteUrl = String(cfg.automatasSiteUrl || 'https://automatas.tech')
      .trim()
      .replace(/\/+$/, '');
    const loginJwt = String(cfg.automatasLoginJwt || '').trim();
    const apiKey = String(cfg.automatasProjectApiKey || '').trim();
    const webhookUrl = String(cfg.automatasWebhookUrl || '').trim();
    const webhookSecret = String(cfg.automatasWebhookSecret || '').trim();
    const hasApiKey = Boolean(apiKey);
    const hasLoginJwt = Boolean(loginJwt);
    return {
      enabled: Boolean(hubUrl && (hasApiKey || hasLoginJwt)),
      hubUrl,
      siteUrl,
      loginJwt,
      apiKey,
      webhookUrl,
      webhookSecret,
      hasApiKey,
      hasLoginJwt
    };
  }

  assertContatoPermitidoModoTeste(cleanPhone) {
    if (!dbService.isContatoPermitidoChatbot) return;
    const check = dbService.isContatoPermitidoChatbot(cleanPhone);
    if (!check.permitido) {
      console.log(`[Meta Filtro Teste] Envio bloqueado para ${cleanPhone} — Modo Teste ativo e número fora da lista cadastrada na tela.`);
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_outbound',
        endpoint: 'bloqueio_local',
        status: 'bloqueado_modo_teste',
        from: cleanPhone,
        motivo: 'Envio bloqueado pelo Modo Teste (fora da lista cadastrada)'
      });
      const err = new Error(
        `Envio bloqueado: Modo Teste ativo e o número ${cleanPhone} não está na lista de contatos permitidos cadastrada na tela.`
      );
      err.statusCode = 403;
      err.code = 'TEST_MODE_BLOCKED';
      throw err;
    }
  }

  async _fetchHubMe(hubUrl, authHeaderName, authHeaderValue) {
    try {
      const resp = await fetch(`${hubUrl}/api/hub/v1/me`, {
        headers: { [authHeaderName]: authHeaderValue },
        signal: AbortSignal.timeout(10000)
      });
      const data = await resp.json().catch(() => ({}));
      return { ok: Boolean(resp.ok && data.success !== false), status: resp.status, data };
    } catch (err) {
      return { ok: false, status: 0, data: { error: err.message } };
    }
  }

  buildHubHeaders(hub, { preferJwt = false, headers = {} } = {}) {
    const out = { ...headers };
    if (preferJwt) {
      if (hub.loginJwt) out['x-project-jwt'] = hub.loginJwt;
      else if (hub.apiKey) out['x-api-key'] = hub.apiKey;
      return out;
    }
    if (hub.apiKey) {
      out['x-api-key'] = hub.apiKey;
    } else if (hub.loginJwt) {
      out['x-project-jwt'] = hub.loginJwt;
    }
    return out;
  }

  resolveAccountToken(phoneNumberId, overrideToken) {
    if (overrideToken && String(overrideToken).trim()) {
      return String(overrideToken).trim();
    }
    if (phoneNumberId && dbService.getWhatsappAccountToken) {
      const accToken = dbService.getWhatsappAccountToken(String(phoneNumberId).trim());
      if (accToken) return accToken;
    }
    return (this.getMetaConfig().accessToken || '').trim();
  }

  /**
   * Normaliza telefone para dígitos puros (ex: 5579999999999)
   */
  normalizePhone(raw) {
    let digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length <= 11 && !digits.startsWith('55')) {
      digits = '55' + digits;
    }
    return digits;
  }

  /**
   * Divide textos longos respeitando o limite oficial de 4096 caracteres da Meta Cloud API
   */
  splitMessage(text, maxLen = 4000) {
    const str = String(text || '');
    if (str.length <= maxLen) return [str];
    const partes = [];
    let restante = str;
    while (restante.length > maxLen) {
      let corte = restante.lastIndexOf('\n', maxLen);
      if (corte < maxLen * 0.5) corte = restante.lastIndexOf(' ', maxLen);
      if (corte < maxLen * 0.5) corte = maxLen;
      partes.push(restante.slice(0, corte).trim());
      restante = restante.slice(corte).trim();
    }
    if (restante) partes.push(restante);
    return partes;
  }

  /**
   * Testa a conexão oficial com a Meta Graph API e retorna dados do número cadastrado
   */
  async testConnection({ phoneNumberId: overridePhoneId, hubUrl, apiKey, loginJwt } = {}) {
    const baseHub = this.getHubConfig();
    const effectiveHub = {
      ...baseHub,
      hubUrl: hubUrl !== undefined ? String(hubUrl).trim().replace(/\/+$/, '') : baseHub.hubUrl,
      apiKey: apiKey !== undefined ? String(apiKey).trim() : baseHub.apiKey,
      loginJwt: loginJwt !== undefined ? String(loginJwt).trim() : baseHub.loginJwt
    };
    effectiveHub.hasApiKey = Boolean(effectiveHub.apiKey);
    effectiveHub.hasLoginJwt = Boolean(effectiveHub.loginJwt);
    effectiveHub.enabled = Boolean(effectiveHub.hubUrl && (effectiveHub.hasApiKey || effectiveHub.hasLoginJwt));

    if (!effectiveHub.enabled) {
      return {
        sucesso: false,
        erro: 'Configure o Token JWT ou a API Key do projeto (aut_live_...) do Automatas Hub para testar a conexão WhatsApp.'
      };
    }

    try {
      const meHeaders = this.buildHubHeaders(effectiveHub);
      const meHeaderName = meHeaders['x-api-key'] ? 'x-api-key' : 'x-project-jwt';
      const meHeaderValue = meHeaders[meHeaderName];
      const meRes = await this._fetchHubMe(effectiveHub.hubUrl, meHeaderName, meHeaderValue);
      if (!meRes.ok) {
        return {
          sucesso: false,
          erro: meRes.data?.error || `Erro HTTP ${meRes.status} ao validar credenciais no Hub Automatas`
        };
      }

      const accounts = Array.isArray(meRes.data?.accounts) ? meRes.data.accounts : [];
      if (accounts.length === 0 && !overridePhoneId) {
        return {
          sucesso: true,
          semNumeroConectado: true,
          projeto: meRes.data?.project?.name || '',
          mensagem: 'Credenciais válidas no Automatas Hub, mas ainda não há número WhatsApp conectado a este projeto.'
        };
      }

      const q = overridePhoneId ? `?phoneNumberId=${encodeURIComponent(overridePhoneId)}` : '';
      const resp = await fetch(`${effectiveHub.hubUrl}/api/hub/v1/phone/test${q}`, {
        headers: this.buildHubHeaders(effectiveHub),
        signal: AbortSignal.timeout(15000)
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.success === false) {
        const errMsg = data.error || `Erro HTTP ${resp.status} no Hub Automatas`;
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'GET /api/hub/v1/phone/test',
          status: 'envio_erro',
          phoneNumberId: overridePhoneId || '',
          type: 'phone_test',
          httpStatus: resp.status,
          motivo: errMsg
        });
        return {
          sucesso: false,
          erro: errMsg,
          codigoErro: data.code || null
        };
      }
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_hub',
        endpoint: 'GET /api/hub/v1/phone/test',
        status: 'enviado_sucesso',
        phoneNumberId: data.id || overridePhoneId || '',
        type: 'phone_test',
        texto: data.displayPhoneNumber || data.verifiedName || '',
        httpStatus: resp.status,
        motivo: `Teste de conexão OK (${data.status || 'CONNECTED'})`
      });
      return {
        sucesso: true,
        id: data.id || overridePhoneId || '',
        displayPhoneNumber: data.displayPhoneNumber || '',
        verifiedName: data.verifiedName || '',
        qualityRating: data.qualityRating || 'UNKNOWN',
        status: data.status || 'CONNECTED'
      };
    } catch (err) {
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_hub',
        endpoint: 'GET /api/hub/v1/phone/test',
        status: 'envio_erro',
        phoneNumberId: overridePhoneId || '',
        type: 'phone_test',
        httpStatus: 0,
        motivo: err.message
      });
      return { sucesso: false, erro: `Falha ao testar via Automatas Hub: ${err.message}` };
    }
  }

  /**
   * Validação de assinatura criptográfica da Meta (X-Hub-Signature-256)
   * Protege o endpoint POST contra requisições forjadas usando crypto.timingSafeEqual
   */
  validateMetaSignature(req, res, next) {
    // 1. Se a requisição veio roteada pelo Hub Automatas.tech, valida X-Automatas-Signature quando configurada
    if (req.headers['x-automatas-hub'] === '1' || req.headers['x-automatas-signature']) {
      const hub = this.getHubConfig();
      const hubSig = req.headers['x-automatas-signature'];
      const projectSlug = String(req.headers['x-automatas-project-slug'] || '');
      if (!hub.webhookSecret) {
        return next();
      }
      if (!hubSig || typeof hubSig !== 'string') {
        console.warn('[Meta Segurança] POST /api/webhook/meta rejeitado: X-Automatas-Signature ausente.');
        this.recordWebhookLog({
          origem: 'automatas_hub',
          status: 'bloqueado_assinatura',
          httpStatus: 401,
          projectSlug,
          motivo: 'Assinatura X-Automatas-Signature ausente.'
        });
        return res.status(401).json({ erro: 'Assinatura X-Automatas-Signature ausente.' });
      }
      if (!req.rawBody) {
        console.warn('[Meta Segurança] POST /api/webhook/meta rejeitado: rawBody ausente para validar assinatura do Hub.');
        this.recordWebhookLog({
          origem: 'automatas_hub',
          status: 'bloqueado_assinatura',
          httpStatus: 500,
          projectSlug,
          motivo: 'rawBody ausente para validar assinatura do Hub.'
        });
        return res.status(500).json({ erro: 'rawBody ausente para validar assinatura do Hub.' });
      }
      try {
        const expected =
          'sha256=' + crypto.createHmac('sha256', hub.webhookSecret).update(req.rawBody).digest('hex');
        const expBuf = Buffer.from(expected, 'utf8');
        const sigBuf = Buffer.from(hubSig, 'utf8');
        if (expBuf.length !== sigBuf.length || !crypto.timingSafeEqual(expBuf, sigBuf)) {
          console.warn('[Meta Segurança] Assinatura X-Automatas-Signature inválida! Requisição bloqueada.');
          this.recordWebhookLog({
            origem: 'automatas_hub',
            status: 'bloqueado_assinatura',
            httpStatus: 401,
            projectSlug,
            motivo: 'Assinatura HMAC X-Automatas-Signature inválida (webhookSecret divergente).'
          });
          return res.status(401).json({ erro: 'Assinatura do Automatas Hub inválida.' });
        }
        return next();
      } catch (err) {
        console.warn('[Meta Segurança] Falha ao validar assinatura do Hub:', err.message);
        this.recordWebhookLog({
          origem: 'automatas_hub',
          status: 'bloqueado_assinatura',
          httpStatus: 500,
          projectSlug,
          motivo: 'Falha ao validar assinatura do Hub: ' + err.message
        });
        return res.status(500).json({ erro: 'Falha ao validar assinatura do Hub: ' + err.message });
      }
    }

    const { appSecret } = this.getMetaConfig();
    const signatureHeader = req.headers['x-hub-signature-256'];

    // Modo permissivo se META_APP_SECRET não estiver configurado ainda
    if (!appSecret) {
      if (process.env.NODE_ENV === 'production') {
        console.warn('[Meta Segurança] META_APP_SECRET não configurado em produção! Configure para validar X-Hub-Signature-256.');
      }
      return next();
    }

    if (!signatureHeader || typeof signatureHeader !== 'string') {
      console.warn('[Meta Segurança] POST /api/webhook/meta rejeitado: cabeçalho X-Hub-Signature-256 ausente.');
      this.recordWebhookLog({
        origem: 'meta_direto',
        status: 'bloqueado_assinatura',
        httpStatus: 401,
        motivo: 'Assinatura X-Hub-Signature-256 ausente.'
      });
      return res.status(401).json({ erro: 'Assinatura X-Hub-Signature-256 ausente.' });
    }

    const rawBody = req.rawBody;
    if (!rawBody) {
      console.error('[Meta Segurança] rawBody não capturado para validação de assinatura.');
      this.recordWebhookLog({
        origem: 'meta_direto',
        status: 'bloqueado_assinatura',
        httpStatus: 500,
        motivo: 'rawBody ausente para validação de assinatura da Meta.'
      });
      return res.status(500).json({ erro: 'Erro interno ao validar assinatura da requisição.' });
    }

    try {
      const expectedSignature =
        'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');

      const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
      const signatureBuffer = Buffer.from(signatureHeader, 'utf8');

      if (
        expectedBuffer.length !== signatureBuffer.length ||
        !crypto.timingSafeEqual(expectedBuffer, signatureBuffer)
      ) {
        console.warn('[Meta Segurança] Assinatura X-Hub-Signature-256 inválida! Requisição bloqueada.');
        this.recordWebhookLog({
          origem: 'meta_direto',
          status: 'bloqueado_assinatura',
          httpStatus: 401,
          motivo: 'Assinatura HMAC X-Hub-Signature-256 inválida.'
        });
        return res.status(401).json({ erro: 'Assinatura da Meta inválida.' });
      }

      return next();
    } catch (err) {
      console.error('[Meta Segurança] Erro ao comparar assinaturas:', err.message);
      this.recordWebhookLog({
        origem: 'meta_direto',
        status: 'bloqueado_assinatura',
        httpStatus: 500,
        motivo: 'Falha na verificação de assinatura da Meta: ' + err.message
      });
      return res.status(500).json({ erro: 'Falha na verificação de assinatura.' });
    }
  }

  /**
   * Validação do Webhook pela Meta (GET /api/webhook/meta)
   */
  verifyWebhook(req, res) {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const { verifyToken } = this.getMetaConfig();

    console.log('[Meta Webhook GET] Solicitação de verificação:', {
      mode,
      tokenReceived: token ? '***' : null,
      challenge
    });

    if (mode === 'subscribe' && token === verifyToken) {
      console.log('[Meta Webhook GET] ✅ Webhook validado com sucesso pela Meta!');
      this.recordWebhookLog({
        direcao: 'inbound',
        origem: 'meta_verificacao',
        endpoint: 'GET /api/webhook/meta',
        status: 'verificacao_ok',
        httpStatus: 200,
        motivo: 'Webhook validado com sucesso (hub.challenge)'
      });
      return res.status(200).type('text/plain').send(challenge || '');
    }

    console.warn('[Meta Webhook GET] ❌ Falha na validação do verify_token.');
    this.recordWebhookLog({
      direcao: 'inbound',
      origem: 'meta_verificacao',
      endpoint: 'GET /api/webhook/meta',
      status: 'verificacao_falha',
      httpStatus: 403,
      motivo: 'verify_token divergente'
    });
    return res.status(403).send('Forbidden');
  }

  /**
   * Envia mensagem de texto via WhatsApp Cloud API Oficial (suporta divisão automática > 4000 chars)
   */
  async sendTextMessage({ to, text, replyToMessageId, phoneNumberId: overridePhoneId, accessToken: overrideToken }) {
    const rawDigits = String(to || '').replace(/\D/g, '');
    const cleanPhone = rawDigits.length >= 12 ? rawDigits : this.normalizePhone(to);

    if (!cleanPhone) {
      throw new Error('Número de telefone de destino inválido.');
    }

    this.assertContatoPermitidoModoTeste(cleanPhone);

    const hub = this.getHubConfig();
    if (hub.enabled && !overrideToken) {
      const partes = this.splitMessage(String(text || ''), 4000);
      const messageIds = [];
      let lastData = null;

      for (let idx = 0; idx < partes.length; idx++) {
        let resp = null;
        try {
          resp = await fetch(`${hub.hubUrl}/api/hub/v1/messages/send`, {
            method: 'POST',
            headers: this.buildHubHeaders(hub, { headers: { 'Content-Type': 'application/json' } }),
            body: JSON.stringify({
              to: cleanPhone,
              text: partes[idx],
              replyToMessageId: idx === 0 ? replyToMessageId : undefined,
              phoneNumberId: overridePhoneId || undefined
            }),
            signal: AbortSignal.timeout(20000)
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || data.success === false) {
            const errMsg = data.error || `Erro HTTP ${resp.status} ao enviar via Automatas Hub`;
            this.recordWebhookLog({
              direcao: 'outbound',
              origem: 'envio_hub',
              endpoint: 'POST /api/hub/v1/messages/send',
              status: 'envio_erro',
              from: cleanPhone,
              phoneNumberId: overridePhoneId || '',
              type: 'text',
              texto: partes[idx],
              httpStatus: resp.status,
              motivo: errMsg
            });
            throw new Error(errMsg);
          }
          lastData = data;
          messageIds.push(data.messageId || `hub_${Date.now()}_${idx}`);
        } catch (err) {
          if (!resp) {
            this.recordWebhookLog({
              direcao: 'outbound',
              origem: 'envio_hub',
              endpoint: 'POST /api/hub/v1/messages/send',
              status: 'envio_erro',
              from: cleanPhone,
              phoneNumberId: overridePhoneId || '',
              type: 'text',
              texto: partes[idx],
              httpStatus: 0,
              motivo: err.message
            });
          }
          throw err;
        }
      }

      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_hub',
        endpoint: 'POST /api/hub/v1/messages/send',
        status: lastData?.simulated ? 'enviado_simulado' : 'enviado_sucesso',
        from: cleanPhone,
        phoneNumberId: overridePhoneId || '',
        messageId: messageIds[0],
        type: 'text',
        texto: text,
        httpStatus: 200,
        motivo: lastData?.simulated ? 'Envio simulado pelo Hub' : 'Mensagem de texto enviada via Automatas Hub'
      });

      return {
        sucesso: true,
        simulado: Boolean(lastData?.simulated),
        messageId: messageIds[0],
        messageIds,
        data: lastData
      };
    }

    const meta = this.getMetaConfig();
    const apiVersion = meta.apiVersion;
    const phoneNumberId = (overridePhoneId || meta.phoneNumberId || '').trim();
    const accessToken = this.resolveAccountToken(phoneNumberId, overrideToken);

    if (!accessToken || !phoneNumberId) {
      console.warn(
        `[Meta WhatsApp] META_ACCESS_TOKEN ou META_PHONE_NUMBER_ID não configurados. Modo simulação para ${cleanPhone}: "${String(text).slice(0, 120)}..."`
      );
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_simulado',
        endpoint: 'simulacao_local',
        status: 'enviado_simulado',
        from: cleanPhone,
        phoneNumberId,
        type: 'text',
        texto: text,
        motivo: 'Sem credenciais Hub/Meta ativas — envio simulado localmente'
      });
      return {
        sucesso: true,
        simulado: true,
        messageId: `sim_${Date.now()}`
      };
    }

    const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;
    const partes = this.splitMessage(String(text || ''), 4000);
    const messageIds = [];
    let lastData = null;

    for (let idx = 0; idx < partes.length; idx++) {
      const payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: cleanPhone,
        type: 'text',
        text: {
          preview_url: false,
          body: partes[idx]
        }
      };

      if (replyToMessageId && idx === 0) {
        payload.context = { message_id: replyToMessageId };
      }

      let response = null;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(20000)
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          const msgErro = data?.error?.message || `Erro HTTP ${response.status} na Meta Graph API`;
          console.error('[Meta WhatsApp] ❌ Erro ao enviar mensagem:', data);
          this.recordWebhookLog({
            direcao: 'outbound',
            origem: 'envio_meta',
            endpoint: `POST graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
            status: 'envio_erro',
            from: cleanPhone,
            phoneNumberId,
            type: 'text',
            texto: partes[idx],
            httpStatus: response.status,
            motivo: msgErro
          });
          throw new Error(msgErro);
        }

        lastData = data;
        messageIds.push(data?.messages?.[0]?.id || `meta_${Date.now()}_${idx}`);
      } catch (err) {
        if (!response) {
          this.recordWebhookLog({
            direcao: 'outbound',
            origem: 'envio_meta',
            endpoint: `POST graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
            status: 'envio_erro',
            from: cleanPhone,
            phoneNumberId,
            type: 'text',
            texto: partes[idx],
            httpStatus: 0,
            motivo: err.message
          });
        }
        throw err;
      }
    }

    this.recordWebhookLog({
      direcao: 'outbound',
      origem: 'envio_meta',
      endpoint: `POST graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
      status: 'enviado_sucesso',
      from: cleanPhone,
      phoneNumberId,
      messageId: messageIds[0],
      type: 'text',
      texto: text,
      httpStatus: 200,
      motivo: 'Mensagem de texto enviada via Meta Graph API'
    });

    return {
      sucesso: true,
      simulado: false,
      messageId: messageIds[0],
      messageIds,
      data: lastData
    };
  }

  /**
   * Envia mensagem de template oficial (para reabertura fora da janela de 24h da Meta)
   */
  async sendTemplateMessage({ to, templateName, languageCode = 'pt_BR', components = [], phoneNumberId: overridePhoneId, accessToken: overrideToken }) {
    const rawDigits = String(to || '').replace(/\D/g, '');
    const cleanPhone = rawDigits.length >= 12 ? rawDigits : this.normalizePhone(to);

    if (!cleanPhone || !templateName) {
      throw new Error('Telefone e nome do template são obrigatórios.');
    }

    this.assertContatoPermitidoModoTeste(cleanPhone);

    const hub = this.getHubConfig();
    if (hub.enabled && !overrideToken) {
      let resp = null;
      try {
        resp = await fetch(`${hub.hubUrl}/api/hub/v1/messages/template`, {
          method: 'POST',
          headers: this.buildHubHeaders(hub, { headers: { 'Content-Type': 'application/json' } }),
          body: JSON.stringify({
            to: cleanPhone,
            templateName,
            languageCode,
            components,
            phoneNumberId: overridePhoneId || undefined
          }),
          signal: AbortSignal.timeout(20000)
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data.success === false) {
          const errMsg = data.error || `Erro HTTP ${resp.status} ao enviar template via Automatas Hub`;
          this.recordWebhookLog({
            direcao: 'outbound',
            origem: 'envio_hub',
            endpoint: 'POST /api/hub/v1/messages/template',
            status: 'envio_erro',
            from: cleanPhone,
            phoneNumberId: overridePhoneId || '',
            type: 'template',
            texto: templateName,
            httpStatus: resp.status,
            motivo: errMsg
          });
          throw new Error(errMsg);
        }
        const messageId = data.data?.messages?.[0]?.id || `hub_tpl_${Date.now()}`;
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'POST /api/hub/v1/messages/template',
          status: data.simulated ? 'enviado_simulado' : 'enviado_sucesso',
          from: cleanPhone,
          phoneNumberId: overridePhoneId || '',
          messageId,
          type: 'template',
          texto: templateName,
          httpStatus: resp.status,
          motivo: data.simulated ? 'Template simulado pelo Hub' : 'Template enviado via Automatas Hub'
        });
        return {
          sucesso: true,
          simulado: Boolean(data.simulated),
          messageId,
          data
        };
      } catch (err) {
        if (!resp) {
          this.recordWebhookLog({
            direcao: 'outbound',
            origem: 'envio_hub',
            endpoint: 'POST /api/hub/v1/messages/template',
            status: 'envio_erro',
            from: cleanPhone,
            phoneNumberId: overridePhoneId || '',
            type: 'template',
            texto: templateName,
            httpStatus: 0,
            motivo: err.message
          });
        }
        throw err;
      }
    }

    const meta = this.getMetaConfig();
    const apiVersion = meta.apiVersion;
    const phoneNumberId = (overridePhoneId || meta.phoneNumberId || '').trim();
    const accessToken = this.resolveAccountToken(phoneNumberId, overrideToken);
    if (!accessToken || !phoneNumberId) {
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_simulado',
        endpoint: 'simulacao_local',
        status: 'enviado_simulado',
        from: cleanPhone,
        phoneNumberId,
        type: 'template',
        texto: templateName,
        motivo: 'Sem credenciais Hub/Meta ativas — template simulado localmente'
      });
      return { sucesso: true, simulado: true, messageId: `sim_tpl_${Date.now()}` };
    }

    const url = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;
    let response = null;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: cleanPhone,
          type: 'template',
          template: {
            name: templateName,
            language: { code: languageCode },
            components
          }
        }),
        signal: AbortSignal.timeout(20000)
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const errMsg = data?.error?.message || `Erro HTTP ${response.status} ao enviar template Meta`;
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_meta',
          endpoint: `POST graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
          status: 'envio_erro',
          from: cleanPhone,
          phoneNumberId,
          type: 'template',
          texto: templateName,
          httpStatus: response.status,
          motivo: errMsg
        });
        throw new Error(errMsg);
      }
      const messageId = data?.messages?.[0]?.id || `meta_tpl_${Date.now()}`;
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_meta',
        endpoint: `POST graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
        status: 'enviado_sucesso',
        from: cleanPhone,
        phoneNumberId,
        messageId,
        type: 'template',
        texto: templateName,
        httpStatus: response.status,
        motivo: 'Template enviado via Meta Graph API'
      });
      return {
        sucesso: true,
        simulado: false,
        messageId,
        data
      };
    } catch (err) {
      if (!response) {
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_meta',
          endpoint: `POST graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`,
          status: 'envio_erro',
          from: cleanPhone,
          phoneNumberId,
          type: 'template',
          texto: templateName,
          httpStatus: 0,
          motivo: err.message
        });
      }
      throw err;
    }
  }

  /**
   * Valida o limite de 5 MB (5242880 bytes) exigido pelo Automatas Hub para envio/upload direto em base64
   */
  validateDirectMediaSize(mediaBase64) {
    const raw = String(mediaBase64 || '').trim();
    const clean = raw.replace(/^data:[^;]+;base64,/, '');
    const byteLength = Buffer.from(clean, 'base64').length;
    const maxBytes = 5 * 1024 * 1024;
    if (byteLength > maxBytes) {
      const err = new Error(
        `Arquivo excede o limite de 5 MB (${maxBytes} bytes) para upload direto em base64. Hospede em HTTPS e envie via mediaUrl.`
      );
      err.statusCode = 413;
      throw err;
    }
    return { cleanBase64: clean, byteLength, maxBytes };
  }

  /**
   * Faz upload reutilizável de mídia (até 5 MB) no Automatas Hub -> retorna mediaId
   */
  async uploadMedia({ mediaBase64, mimeType, filename, phoneNumberId } = {}) {
    if (!mediaBase64) {
      throw new Error('mediaBase64 é obrigatório para upload de mídia.');
    }
    const hub = this.getHubConfig();
    if (!hub.enabled) {
      throw new Error('Configure o Token JWT ou a API Key do projeto (aut_live_...) para enviar mídia pelo Automatas Hub.');
    }

    this.validateDirectMediaSize(mediaBase64);

    let resp = null;
    try {
      resp = await fetch(`${hub.hubUrl}/api/hub/v1/media/upload`, {
        method: 'POST',
        headers: this.buildHubHeaders(hub, { headers: { 'Content-Type': 'application/json' } }),
        body: JSON.stringify({
          mediaBase64: String(mediaBase64),
          mimeType: mimeType || undefined,
          filename: filename || undefined,
          phoneNumberId: phoneNumberId || undefined
        }),
        signal: AbortSignal.timeout(45000)
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.success === false) {
        const errMsg = data.error || `Erro HTTP ${resp.status} ao enviar mídia para o Automatas Hub`;
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'POST /api/hub/v1/media/upload',
          status: 'envio_erro',
          phoneNumberId: phoneNumberId || '',
          type: 'upload_media',
          texto: filename || mimeType || '[base64]',
          httpStatus: resp.status,
          motivo: errMsg
        });
        const err = new Error(errMsg);
        err.statusCode = resp.status;
        throw err;
      }
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_hub',
        endpoint: 'POST /api/hub/v1/media/upload',
        status: 'enviado_sucesso',
        phoneNumberId: phoneNumberId || '',
        messageId: data.mediaId || '',
        type: 'upload_media',
        texto: filename || mimeType || '[base64]',
        httpStatus: resp.status,
        motivo: 'Upload de mídia concluído no Automatas Hub'
      });
      return {
        sucesso: true,
        mediaId: data.mediaId,
        sizeBytes: data.sizeBytes,
        maxBytes: data.maxBytes || 5242880,
        data
      };
    } catch (err) {
      if (!resp) {
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'POST /api/hub/v1/media/upload',
          status: 'envio_erro',
          phoneNumberId: phoneNumberId || '',
          type: 'upload_media',
          texto: filename || mimeType || '[base64]',
          httpStatus: 0,
          motivo: err.message
        });
      }
      throw err;
    }
  }

  /**
   * Envia mídia WhatsApp via link HTTPS (mediaUrl), mediaId reutilizável ou mediaBase64 (máx. 5 MB)
   */
  async sendMediaMessage({
    to,
    type,
    mediaUrl,
    mediaId,
    mediaBase64,
    mimeType,
    filename,
    caption,
    replyToMessageId,
    phoneNumberId: overridePhoneId
  } = {}) {
    const cleanPhone = this.normalizePhone(to);
    if (!cleanPhone) {
      throw new Error('Número de telefone de destino inválido.');
    }
    this.assertContatoPermitidoModoTeste(cleanPhone);
    const allowedTypes = ['image', 'video', 'audio', 'document', 'sticker'];
    if (!allowedTypes.includes(String(type || '').trim())) {
      throw new Error(`Tipo de mídia inválido. Use um de: ${allowedTypes.join(', ')}.`);
    }
    if (!mediaUrl && !mediaId && !mediaBase64) {
      throw new Error('Informe mediaUrl, mediaId ou mediaBase64 para enviar mídia.');
    }

    const hub = this.getHubConfig();
    if (!hub.enabled) {
      throw new Error('Configure o Token JWT ou a API Key do projeto (aut_live_...) para enviar mídias pelo Automatas Hub.');
    }

    if (mediaBase64 && !mediaUrl && !mediaId) {
      this.validateDirectMediaSize(mediaBase64);
    }

    let resp = null;
    try {
      resp = await fetch(`${hub.hubUrl}/api/hub/v1/messages/media`, {
        method: 'POST',
        headers: this.buildHubHeaders(hub, { headers: { 'Content-Type': 'application/json' } }),
        body: JSON.stringify({
          to: cleanPhone,
          type: String(type).trim(),
          mediaUrl: mediaUrl || undefined,
          mediaId: mediaId || undefined,
          mediaBase64: mediaBase64 || undefined,
          mimeType: mimeType || undefined,
          filename: filename || undefined,
          caption: caption || undefined,
          replyToMessageId: replyToMessageId || undefined,
          phoneNumberId: overridePhoneId || undefined
        }),
        signal: AbortSignal.timeout(45000)
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.success === false) {
        const errMsg = data.error || `Erro HTTP ${resp.status} ao enviar mídia via Automatas Hub`;
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'POST /api/hub/v1/messages/media',
          status: 'envio_erro',
          from: cleanPhone,
          phoneNumberId: overridePhoneId || '',
          type: String(type).trim(),
          texto: caption || filename || mediaUrl || '[mídia]',
          httpStatus: resp.status,
          motivo: errMsg
        });
        const err = new Error(errMsg);
        err.statusCode = resp.status;
        throw err;
      }
      const messageId = data.messageId || data.data?.messages?.[0]?.id || `hub_media_${Date.now()}`;
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_hub',
        endpoint: 'POST /api/hub/v1/messages/media',
        status: data.simulated ? 'enviado_simulado' : 'enviado_sucesso',
        from: cleanPhone,
        phoneNumberId: overridePhoneId || '',
        messageId,
        type: String(type).trim(),
        texto: caption || filename || mediaUrl || '[mídia]',
        httpStatus: resp.status,
        motivo: data.simulated ? 'Mídia simulada pelo Hub' : 'Mídia enviada via Automatas Hub'
      });
      return {
        sucesso: true,
        simulado: Boolean(data.simulated),
        messageId,
        data
      };
    } catch (err) {
      if (!resp) {
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'POST /api/hub/v1/messages/media',
          status: 'envio_erro',
          from: cleanPhone,
          phoneNumberId: overridePhoneId || '',
          type: String(type).trim(),
          texto: caption || filename || mediaUrl || '[mídia]',
          httpStatus: 0,
          motivo: err.message
        });
      }
      throw err;
    }
  }

  /**
   * Marca mensagem recebida como lida (check azul) na Meta Cloud API
   */
  async markAsRead(messageId, overridePhoneId) {
    if (!messageId) return;
    const hub = this.getHubConfig();
    if (hub.enabled) {
      try {
        const resp = await fetch(`${hub.hubUrl}/api/hub/v1/messages/read`, {
          method: 'POST',
          headers: this.buildHubHeaders(hub, { headers: { 'Content-Type': 'application/json' } }),
          body: JSON.stringify({
            messageId,
            phoneNumberId: overridePhoneId || undefined
          }),
          signal: AbortSignal.timeout(10000)
        });
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'POST /api/hub/v1/messages/read',
          status: resp.ok ? 'enviado_sucesso' : 'envio_erro',
          phoneNumberId: overridePhoneId || '',
          messageId,
          type: 'read_receipt',
          httpStatus: resp.status,
          motivo: resp.ok ? 'Confirmação de leitura enviada via Hub' : `Falha HTTP ${resp.status} ao marcar como lida`
        });
      } catch (err) {
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'POST /api/hub/v1/messages/read',
          status: 'envio_erro',
          phoneNumberId: overridePhoneId || '',
          messageId,
          type: 'read_receipt',
          httpStatus: 0,
          motivo: err.message
        });
      }
      return;
    }

    const meta = this.getMetaConfig();
    const phoneNumberId = (overridePhoneId || meta.phoneNumberId || '').trim();
    const accessToken = this.resolveAccountToken(phoneNumberId);

    if (!accessToken || !phoneNumberId || !messageId) return;

    try {
      const resp = await fetch(`https://graph.facebook.com/${meta.apiVersion}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId
        }),
        signal: AbortSignal.timeout(10000)
      });
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_meta',
        endpoint: `POST graph.facebook.com/${meta.apiVersion}/${phoneNumberId}/messages (read)`,
        status: resp.ok ? 'enviado_sucesso' : 'envio_erro',
        phoneNumberId,
        messageId,
        type: 'read_receipt',
        httpStatus: resp.status,
        motivo: resp.ok ? 'Confirmação de leitura enviada à Meta' : `Falha HTTP ${resp.status} ao marcar como lida`
      });
    } catch (err) {
      console.warn('[Meta WhatsApp] Aviso ao marcar mensagem como lida:', err.message);
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_meta',
        endpoint: `POST graph.facebook.com/${meta.apiVersion}/${phoneNumberId}/messages (read)`,
        status: 'envio_erro',
        phoneNumberId,
        messageId,
        type: 'read_receipt',
        httpStatus: 0,
        motivo: err.message
      });
    }
  }

  /**
   * Download oficial de mídia via Meta Graph API (2 etapas):
   * 1) GET /{apiVersion}/{mediaId} -> obtém URL temporária autenticada e mime_type
   * 2) GET {url} com Bearer token -> retorna Buffer binário
   */
  async downloadMedia(mediaId, overrideToken, phoneNumberId) {
    if (!mediaId) {
      throw new Error('mediaId obrigatório para download de mídia da Meta.');
    }

    const hub = this.getHubConfig();
    if (hub.enabled && !overrideToken) {
      const q = phoneNumberId ? `?phoneNumberId=${encodeURIComponent(phoneNumberId)}` : '';
      let resp = null;
      try {
        resp = await fetch(`${hub.hubUrl}/api/hub/v1/media/${encodeURIComponent(mediaId)}${q}`, {
          headers: this.buildHubHeaders(hub),
          signal: AbortSignal.timeout(45000)
        });
        if (!resp.ok) {
          const errData = await resp.json().catch(() => ({}));
          const errMsg = errData.error || `Falha ao baixar mídia ${mediaId} via Hub (HTTP ${resp.status})`;
          this.recordWebhookLog({
            direcao: 'outbound',
            origem: 'envio_hub',
            endpoint: 'GET /api/hub/v1/media/:mediaId',
            status: 'envio_erro',
            phoneNumberId: phoneNumberId || '',
            messageId: mediaId,
            type: 'download_media',
            httpStatus: resp.status,
            motivo: errMsg
          });
          throw new Error(errMsg);
        }
        const buffer = Buffer.from(await resp.arrayBuffer());
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'GET /api/hub/v1/media/:mediaId',
          status: 'enviado_sucesso',
          phoneNumberId: phoneNumberId || '',
          messageId: mediaId,
          type: 'download_media',
          httpStatus: resp.status,
          motivo: `Mídia baixada via Hub (${buffer.length} bytes)`
        });
        return {
          buffer,
          mimeType: resp.headers.get('content-type') || 'application/octet-stream',
          fileSize: buffer.length,
          sha256: resp.headers.get('x-media-sha256') || null
        };
      } catch (err) {
        if (!resp) {
          this.recordWebhookLog({
            direcao: 'outbound',
            origem: 'envio_hub',
            endpoint: 'GET /api/hub/v1/media/:mediaId',
            status: 'envio_erro',
            phoneNumberId: phoneNumberId || '',
            messageId: mediaId,
            type: 'download_media',
            httpStatus: 0,
            motivo: err.message
          });
        }
        throw err;
      }
    }

    const meta = this.getMetaConfig();
    const accessToken = (overrideToken || meta.accessToken || '').trim();

    if (!accessToken) {
      throw new Error('META_ACCESS_TOKEN não configurado para download de mídias.');
    }

    // Etapa 1: Consultar metadados e URL da mídia
    const metaResp = await fetch(`https://graph.facebook.com/${meta.apiVersion}/${mediaId}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15000)
    });

    const metaJson = await metaResp.json().catch(() => ({}));
    if (!metaResp.ok || !metaJson.url) {
      const errMsg = metaJson?.error?.message || `Falha ao obter URL da mídia ${mediaId}`;
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_meta',
        endpoint: `GET graph.facebook.com/${meta.apiVersion}/${mediaId}`,
        status: 'envio_erro',
        phoneNumberId: phoneNumberId || '',
        messageId: mediaId,
        type: 'download_media',
        httpStatus: metaResp.status,
        motivo: errMsg
      });
      throw new Error(errMsg);
    }

    // Etapa 2: Baixar binário da URL assinada da Meta
    const binResp = await fetch(metaJson.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(45000)
    });

    if (!binResp.ok) {
      const errMsg = `Falha ao baixar binário da mídia ${mediaId} (HTTP ${binResp.status})`;
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_meta',
        endpoint: `GET graph.facebook.com/${meta.apiVersion}/${mediaId}`,
        status: 'envio_erro',
        phoneNumberId: phoneNumberId || '',
        messageId: mediaId,
        type: 'download_media',
        httpStatus: binResp.status,
        motivo: errMsg
      });
      throw new Error(errMsg);
    }

    const arrayBuffer = await binResp.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    this.recordWebhookLog({
      direcao: 'outbound',
      origem: 'envio_meta',
      endpoint: `GET graph.facebook.com/${meta.apiVersion}/${mediaId}`,
      status: 'enviado_sucesso',
      phoneNumberId: phoneNumberId || '',
      messageId: mediaId,
      type: 'download_media',
      httpStatus: binResp.status,
      motivo: `Mídia baixada da Meta (${buffer.length} bytes)`
    });

    return {
      buffer,
      mimeType: metaJson.mime_type || binResp.headers.get('content-type') || 'application/octet-stream',
      fileSize: metaJson.file_size || buffer.length,
      sha256: metaJson.sha256 || null
    };
  }

  /**
   * Remove dados sensíveis antes de enviar contas conectadas para o frontend
   */
  sanitizePublicAccount(acc) {
    if (!acc) return null;
    const meta = this.getMetaConfig();
    return {
      phoneNumberId: String(acc.phoneNumberId || ''),
      wabaId: acc.wabaId || '',
      businessId: acc.businessId || '',
      displayPhoneNumber: acc.displayPhoneNumber || '',
      verifiedName: acc.verifiedName || '',
      qualityRating: acc.qualityRating || '',
      status: acc.status || 'active',
      isCoexistence: Boolean(acc.isCoexistence),
      onboardingMode: acc.onboardingMode || 'standard',
      authType: acc.authType || 'embedded_signup',
      userId: acc.userId || '',
      userName: acc.userName || '',
      userEmail: acc.userEmail || '',
      userPicture: acc.userPicture || '',
      tokenExchanged: Boolean(acc.tokenExchanged),
      webhookSubscribed: Boolean(acc.webhookSubscribed),
      contactsSynced: Boolean(acc.contactsSynced),
      historySynced: Boolean(acc.historySynced),
      lastSyncAt: acc.lastSyncAt || null,
      syncWarnings: Array.isArray(acc.syncWarnings) ? acc.syncWarnings : [],
      hasAccessToken: Boolean(acc.accessToken || meta.accessToken),
      isActive: Boolean(meta.phoneNumberId && String(acc.phoneNumberId) === String(meta.phoneNumberId)),
      connectedAt: acc.connectedAt || null,
      updatedAt: acc.updatedAt || null
    };
  }

  getPublicAuthState() {
    const hub = this.getHubConfig();

    return {
      mode: 'hub',
      hubEnabled: hub.enabled,
      hubConnected: false,
      hubUrl: hub.hubUrl || 'https://api.automatas.tech',
      hubSiteUrl: hub.siteUrl || 'https://automatas.tech',
      hubLoginJwt: hub.loginJwt || '',
      hasHubLoginJwt: hub.hasLoginJwt,
      hasHubApiKey: hub.hasApiKey,
      hubWebhookUrl: hub.webhookUrl || '',
      hasHubWebhookSecret: Boolean(hub.webhookSecret),
      connected: false,
      activePhoneNumberId: '',
      hasAccessToken: hub.hasApiKey,
      activeAccount: null,
      accounts: []
    };
  }

  async getPublicAuthStateAsync() {
    const hub = this.getHubConfig();
    const localState = this.getPublicAuthState();
    if (!hub.enabled) {
      return localState;
    }

    try {
      const [apiRes, jwtRes] = await Promise.all([
        hub.hasApiKey ? this._fetchHubMe(hub.hubUrl, 'x-api-key', hub.apiKey) : Promise.resolve(null),
        hub.hasLoginJwt ? this._fetchHubMe(hub.hubUrl, 'x-project-jwt', hub.loginJwt) : Promise.resolve(null)
      ]);

      // Caso 1: API Key informada e inválida, mas JWT é válido -> alerta explícito sem mascarar erro
      if (hub.hasApiKey && apiRes && !apiRes.ok && hub.hasLoginJwt && jwtRes && jwtRes.ok) {
        const projName = jwtRes.data?.project?.name || 'o projeto';
        const hubError = `API Key (aut_live_...) inválida ou revogada no Automatas Hub (${apiRes.data?.error || 'HTTP ' + apiRes.status}). O Token JWT é válido para "${projName}", mas atualize ou limpe a API Key incorreta.`;
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'GET /api/hub/v1/me',
          status: 'envio_erro',
          type: 'hub_auth',
          httpStatus: apiRes.status || 401,
          motivo: hubError
        });
        return {
          ...localState,
          mode: 'hub',
          hubEnabled: true,
          hubConnected: false,
          hubUrl: hub.hubUrl,
          hubSiteUrl: hub.siteUrl,
          hubLoginJwt: hub.loginJwt,
          hasHubLoginJwt: hub.hasLoginJwt,
          hasHubApiKey: hub.hasApiKey,
          hubWebhookUrl: hub.webhookUrl,
          hasHubWebhookSecret: Boolean(hub.webhookSecret),
          hubError
        };
      }

      // Caso 2: Todas as credenciais informadas falharam
      const primaryRes = (apiRes && apiRes.ok) ? apiRes : ((jwtRes && jwtRes.ok) ? jwtRes : null);
      if (!primaryRes) {
        const erros = [];
        if (hub.hasApiKey && apiRes && !apiRes.ok) {
          erros.push(`API Key: ${apiRes.data?.error || `HTTP ${apiRes.status}`}`);
        }
        if (hub.hasLoginJwt && jwtRes && !jwtRes.ok) {
          erros.push(`Token JWT: ${jwtRes.data?.error || `HTTP ${jwtRes.status}`}`);
        }
        const hubError = erros.length > 0 ? erros.join(' | ') : 'Falha ao validar credenciais no Hub Automatas';
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'GET /api/hub/v1/me',
          status: 'envio_erro',
          type: 'hub_auth',
          httpStatus: apiRes?.status || jwtRes?.status || 0,
          motivo: hubError
        });
        return {
          ...localState,
          mode: 'hub',
          hubEnabled: true,
          hubConnected: false,
          hubUrl: hub.hubUrl,
          hubSiteUrl: hub.siteUrl,
          hubLoginJwt: hub.loginJwt,
          hasHubLoginJwt: hub.hasLoginJwt,
          hasHubApiKey: hub.hasApiKey,
          hubWebhookUrl: hub.webhookUrl,
          hasHubWebhookSecret: Boolean(hub.webhookSecret),
          hubError
        };
      }

      const data = primaryRes.data || {};
      const configPatch = {};
      const remoteSecret = String(data.project?.webhookSecret || '').trim();
      if (remoteSecret && remoteSecret !== hub.webhookSecret) {
        configPatch.automatasWebhookSecret = remoteSecret;
      }
      const remoteWebhookUrl = String(data.project?.webhookUrl || '').trim();
      if (remoteWebhookUrl && !hub.webhookUrl) {
        configPatch.automatasWebhookUrl = remoteWebhookUrl;
      }

      let effectiveLoginJwt = String(data.project?.loginJwt || hub.loginJwt || '').trim();
      let hubWarning = '';

      if (apiRes && apiRes.ok) {
        const jwtInvalid = hub.hasLoginJwt && jwtRes && !jwtRes.ok;
        const jwtMismatched =
          hub.hasLoginJwt &&
          jwtRes &&
          jwtRes.ok &&
          apiRes.data?.project?.id &&
          jwtRes.data?.project?.id &&
          String(jwtRes.data.project.id) !== String(apiRes.data.project.id);

        if (!effectiveLoginJwt || jwtInvalid || jwtMismatched) {
          try {
            const dashResp = await fetch(`${hub.hubUrl}/api/hub/v1/dashboard`, {
              headers: { 'x-api-key': hub.apiKey },
              signal: AbortSignal.timeout(8000)
            });
            const dashData = await dashResp.json().catch(() => ({}));
            const fetchedJwt = String(dashData?.project?.loginJwt || '').trim();
            if (dashResp.ok && fetchedJwt) {
              effectiveLoginJwt = fetchedJwt;
              configPatch.automatasLoginJwt = fetchedJwt;
              if (jwtInvalid || jwtMismatched) {
                hubWarning = 'O Token JWT informado estava inválido ou era de outro projeto e foi atualizado automaticamente pelo Automatas Hub usando a API Key válida.';
              }
            } else if (jwtInvalid || jwtMismatched) {
              hubWarning = 'A API Key é válida, mas não foi possível atualizar o Token JWT automaticamente.';
            }
          } catch {
            if (jwtInvalid || jwtMismatched) {
              hubWarning = 'A API Key é válida, mas ocorreu erro ao sincronizar o Token JWT automaticamente.';
            }
          }
        }
      }

      if (Object.keys(configPatch).length > 0 && dbService.saveConfig) {
        dbService.saveConfig(configPatch);
      }

      const activeId = String(data.activePhoneNumberId || '');
      const accounts = Array.isArray(data.accounts)
        ? data.accounts.map((a) => ({
          ...a,
          isActive: Boolean(activeId && String(a.phoneNumberId) === activeId)
        }))
        : [];
      const activeAccount = accounts.find((a) => a.isActive) || accounts[0] || null;
      const finalWebhookUrl = hub.webhookUrl || remoteWebhookUrl || '';
      const finalWebhookSecret = remoteSecret || hub.webhookSecret || '';
      const { webhookSecret: _ignoredSecret, ...publicProject } = data.project || {};

      return {
        mode: 'hub',
        hubEnabled: true,
        hubConnected: true,
        hubUrl: hub.hubUrl,
        hubSiteUrl: hub.siteUrl,
        hubLoginJwt: effectiveLoginJwt,
        hasHubLoginJwt: Boolean(effectiveLoginJwt),
        hasHubApiKey: hub.hasApiKey,
        hubWebhookUrl: finalWebhookUrl,
        hasHubWebhookSecret: Boolean(finalWebhookSecret),
        hubProject: data.project ? publicProject : null,
        ...(hubWarning ? { hubWarning } : {}),
        connected: accounts.length > 0,
        activePhoneNumberId: activeId || activeAccount?.phoneNumberId || '',
        hasAccessToken: hub.hasApiKey || Boolean(effectiveLoginJwt),
        activeAccount,
        accounts
      };
    } catch (err) {
      const hubError = `Não foi possível conectar ao Automatas Hub: ${err.message}`;
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_hub',
        endpoint: 'GET /api/hub/v1/me',
        status: 'envio_erro',
        type: 'hub_auth',
        httpStatus: 0,
        motivo: hubError
      });
      return {
        ...localState,
        mode: 'hub',
        hubEnabled: true,
        hubConnected: false,
        hubUrl: hub.hubUrl,
        hubSiteUrl: hub.siteUrl,
        hubLoginJwt: hub.loginJwt,
        hasHubLoginJwt: hub.hasLoginJwt,
        hasHubApiKey: hub.hasApiKey,
        hubWebhookUrl: hub.webhookUrl,
        hasHubWebhookSecret: Boolean(hub.webhookSecret),
        hubError
      };
    }
  }

  async saveAndSyncHubConfig({ hubUrl, siteUrl, loginJwt, apiKey, webhookSecret, webhookUrl } = {}) {
    const prevHub = this.getHubConfig();
    const patch = { automatasHubGerenciadoNaTela: true };
    if (hubUrl !== undefined) patch.automatasHubUrl = String(hubUrl).trim().replace(/\/+$/, '');
    if (siteUrl !== undefined) patch.automatasSiteUrl = String(siteUrl).trim().replace(/\/+$/, '');
    if (loginJwt !== undefined) patch.automatasLoginJwt = String(loginJwt).trim();
    if (apiKey !== undefined) {
      const trimmedKey = String(apiKey).trim();
      patch.automatasProjectApiKey = trimmedKey;
    }
    if (webhookUrl !== undefined) patch.automatasWebhookUrl = String(webhookUrl).trim();
    if (webhookSecret !== undefined) {
      patch.automatasWebhookSecret = String(webhookSecret).trim();
    } else {
      const apiKeyChanged = apiKey !== undefined && String(apiKey).trim() !== prevHub.apiKey;
      const jwtChanged = loginJwt !== undefined && String(loginJwt).trim() !== prevHub.loginJwt;
      if (apiKeyChanged || jwtChanged) {
        patch.automatasWebhookSecret = '';
      }
    }
    dbService.saveConfig(patch);

    const hub = this.getHubConfig();
    if (!hub.enabled) {
      throw new Error('Informe a URL do Hub e o Token de Login (JWT) ou a API Key do projeto (aut_live_...).');
    }

    const state = await this.getPublicAuthStateAsync();
    const freshHub = this.getHubConfig();

    let webhookSynced = false;
    const warnings = [];
    if (state.hubWarning) warnings.push(state.hubWarning);

    const targetWebhookUrl = String(webhookUrl !== undefined ? webhookUrl : freshHub.webhookUrl || '').trim();
    if (state.hubConnected && targetWebhookUrl) {
      try {
        const wbResp = await fetch(`${freshHub.hubUrl}/api/hub/v1/webhook`, {
          method: 'PATCH',
          headers: this.buildHubHeaders(freshHub, { headers: { 'Content-Type': 'application/json' } }),
          body: JSON.stringify({ webhookUrl: targetWebhookUrl }),
          signal: AbortSignal.timeout(10000)
        });
        const wbData = await wbResp.json().catch(() => ({}));
        if (wbResp.ok && wbData.success !== false) {
          webhookSynced = true;
          this.recordWebhookLog({
            direcao: 'outbound',
            origem: 'envio_hub',
            endpoint: 'PATCH /api/hub/v1/webhook',
            status: 'webhook_sync_ok',
            type: 'webhook_sync',
            texto: targetWebhookUrl,
            httpStatus: wbResp.status,
            motivo: 'URL de webhook registrada com sucesso no Automatas Hub'
          });
        } else {
          const errMsg = wbData.error || `Falha HTTP ${wbResp.status} ao registrar webhook no Hub Automatas.`;
          this.recordWebhookLog({
            direcao: 'outbound',
            origem: 'envio_hub',
            endpoint: 'PATCH /api/hub/v1/webhook',
            status: 'webhook_sync_erro',
            type: 'webhook_sync',
            texto: targetWebhookUrl,
            httpStatus: wbResp.status,
            motivo: errMsg
          });
          warnings.push(errMsg);
        }
      } catch (err) {
        const errMsg = `Não foi possível registrar webhook no Hub Automatas: ${err.message}`;
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'PATCH /api/hub/v1/webhook',
          status: 'webhook_sync_erro',
          type: 'webhook_sync',
          texto: targetWebhookUrl,
          httpStatus: 0,
          motivo: errMsg
        });
        warnings.push(errMsg);
      }
    }

    const combinedWarning = warnings.join(' · ');
    return {
      ...state,
      webhookSynced,
      ...(combinedWarning ? { hubWarning: combinedWarning } : {})
    };
  }

  async createConnectTicket({ scopes = ['connect:whatsapp'], ttlSeconds = 300 } = {}) {
    const hub = this.getHubConfig();
    if (!hub.enabled) {
      return {
        sucesso: false,
        erro: 'Configure o Token JWT ou a API Key do projeto no Automatas Hub antes de gerar ticket de conexão.'
      };
    }
    try {
      const resp = await fetch(`${hub.hubUrl}/api/hub/v1/connect-ticket`, {
        method: 'POST',
        headers: this.buildHubHeaders(hub, { headers: { 'Content-Type': 'application/json' } }),
        body: JSON.stringify({ scopes, ttlSeconds }),
        signal: AbortSignal.timeout(10000)
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.success === false || !data.ticket) {
        const errMsg = data.error || `HTTP ${resp.status} ao gerar ticket de conexão no Automatas Hub`;
        this.recordWebhookLog({
          direcao: 'outbound',
          origem: 'envio_hub',
          endpoint: 'POST /api/hub/v1/connect-ticket',
          status: 'envio_erro',
          type: 'connect_ticket',
          httpStatus: resp.status,
          motivo: errMsg
        });
        return {
          sucesso: false,
          erro: errMsg
        };
      }
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_hub',
        endpoint: 'POST /api/hub/v1/connect-ticket',
        status: 'enviado_sucesso',
        type: 'connect_ticket',
        httpStatus: resp.status,
        motivo: 'Ticket de uso único gerado com sucesso'
      });
      return {
        sucesso: true,
        ticket: data.ticket,
        ticketId: data.ticketId || null,
        expiresAt: data.expiresAt || null,
        connectFragment: data.connectFragment || `#ticket=${encodeURIComponent(data.ticket)}`,
        siteUrl: hub.siteUrl
      };
    } catch (err) {
      this.recordWebhookLog({
        direcao: 'outbound',
        origem: 'envio_hub',
        endpoint: 'POST /api/hub/v1/connect-ticket',
        status: 'envio_erro',
        type: 'connect_ticket',
        httpStatus: 0,
        motivo: err.message
      });
      return { sucesso: false, erro: `Falha ao gerar ticket de conexão: ${err.message}` };
    }
  }

  async ativarConexaoManual({ phoneNumberId, accessToken, wabaId, businessId, verifyToken, appSecret, apiVersion, usarEnv = false } = {}) {
    const meta = this.getMetaConfig();
    const resolvedPhoneId = String((usarEnv ? meta.phoneNumberId : phoneNumberId) || meta.phoneNumberId || '').trim();
    const resolvedToken = String((usarEnv ? meta.accessToken : accessToken) || meta.accessToken || '').trim();
    const resolvedVersion = String(apiVersion || meta.apiVersion || 'v24.0').trim();

    if (!resolvedPhoneId || !resolvedToken) {
      return {
        sucesso: false,
        erro: 'Informe o Phone Number ID e o Access Token da Meta para conectar.'
      };
    }

    const teste = await this.testConnection({
      accessToken: resolvedToken,
      phoneNumberId: resolvedPhoneId,
      apiVersion: resolvedVersion
    });

    if (!teste.sucesso) {
      return {
        sucesso: false,
        erro: teste.erro || 'Não foi possível validar o token na Meta Graph API.',
        codigoErro: teste.codigoErro || null
      };
    }

    const patch = {
      metaPhoneNumberId: resolvedPhoneId,
      metaAccessToken: resolvedToken,
      metaApiVersion: resolvedVersion
    };
    if (wabaId) patch.metaWabaId = String(wabaId).trim();
    if (businessId) patch.metaBusinessId = String(businessId).trim();
    if (verifyToken) patch.metaVerifyToken = String(verifyToken).trim();
    if (appSecret) patch.metaAppSecret = String(appSecret).trim();
    dbService.saveConfig(patch);

    dbService.upsertWhatsappAccount({
      phoneNumberId: resolvedPhoneId,
      wabaId: wabaId ? String(wabaId).trim() : (meta.wabaId || ''),
      businessId: businessId ? String(businessId).trim() : (meta.businessId || ''),
      displayPhoneNumber: teste.displayPhoneNumber || '',
      verifiedName: teste.verifiedName || 'WhatsApp Business (Cloud API)',
      qualityRating: teste.qualityRating || '',
      status: teste.status || 'CONNECTED',
      accessToken: resolvedToken,
      userName: 'Configuração Oficial',
      isCoexistence: false,
      onboardingMode: 'system_user',
      authType: 'system_user'
    });

    return {
      sucesso: true,
      ...this.getPublicAuthState()
    };
  }

  async _postSmbAppSync(phoneNumberId, token, syncType, apiVersion) {
    try {
      const resp = await fetch(
        `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/smb_app_data`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            sync_type: syncType
          }),
          signal: AbortSignal.timeout(15000)
        }
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return { ok: false, warning: `Sync "${syncType}": ${data?.error?.message || `HTTP ${resp.status}`}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, warning: `Sync "${syncType}": ${err.message}` };
    }
  }

  async triggerCoexistenceSync(phoneNumberId, overrideToken) {
    const hub = this.getHubConfig();
    if (hub.enabled && !overrideToken) {
      const resp = await fetch(`${hub.hubUrl}/api/hub/v1/coexistence/sync`, {
        method: 'POST',
        headers: this.buildHubHeaders(hub, { headers: { 'Content-Type': 'application/json' } }),
        body: JSON.stringify({ phoneNumberId: phoneNumberId || undefined }),
        signal: AbortSignal.timeout(20000)
      });
      const data = await resp.json().catch(() => ({}));
      const sr = data.syncResult || {};
      return {
        sucesso: Boolean(data.success),
        contactsSynced: Boolean(sr.contactsSynced),
        historySynced: Boolean(sr.historySynced),
        syncedAt: sr.syncedAt || new Date().toISOString(),
        warnings: Array.isArray(sr.warnings) ? sr.warnings : (data.error ? [data.error] : []),
        ...(await this.getPublicAuthStateAsync())
      };
    }

    const meta = this.getMetaConfig();
    const targetPhoneId = String(phoneNumberId || meta.phoneNumberId || '').trim();
    const token = this.resolveAccountToken(targetPhoneId, overrideToken);
    const warnings = [];
    const syncedAt = new Date().toISOString();

    if (!targetPhoneId) {
      return { sucesso: false, erro: 'Phone Number ID não informado para sincronização.' };
    }
    if (!token) {
      return {
        sucesso: false,
        contactsSynced: false,
        historySynced: false,
        syncedAt,
        warnings: ['Token de acesso indisponível. Configure META_APP_SECRET ou META_ACCESS_TOKEN.']
      };
    }

    const contactsRes = await this._postSmbAppSync(targetPhoneId, token, 'smb_app_state_sync', meta.apiVersion);
    if (!contactsRes.ok && contactsRes.warning) warnings.push(contactsRes.warning);

    const historyRes = await this._postSmbAppSync(targetPhoneId, token, 'history', meta.apiVersion);
    if (!historyRes.ok && historyRes.warning) warnings.push(historyRes.warning);

    if (dbService.upsertWhatsappAccount) {
      dbService.upsertWhatsappAccount({
        phoneNumberId: targetPhoneId,
        isCoexistence: true,
        onboardingMode: 'coexistence',
        contactsSynced: contactsRes.ok,
        historySynced: historyRes.ok,
        lastSyncAt: syncedAt,
        syncWarnings: warnings
      });
    }

    return {
      sucesso: contactsRes.ok || historyRes.ok,
      contactsSynced: contactsRes.ok,
      historySynced: historyRes.ok,
      syncedAt,
      warnings,
      ...this.getPublicAuthState()
    };
  }

  async discoverWhatsappNumbersFromUserToken(userToken, apiVersion) {
    const discovered = [];
    const seen = new Set();

    const addPhones = (waba, biz) => {
      const phones = waba?.phone_numbers?.data || [];
      for (const p of phones) {
        if (!p?.id || seen.has(String(p.id))) continue;
        seen.add(String(p.id));
        discovered.push({
          phoneNumberId: String(p.id),
          displayPhoneNumber: p.display_phone_number || '',
          verifiedName: p.verified_name || waba?.name || '',
          qualityRating: p.quality_rating || '',
          status: p.status || 'active',
          wabaId: waba?.id ? String(waba.id) : '',
          businessId: biz?.id ? String(biz.id) : '',
          businessName: biz?.name || ''
        });
      }
    };

    const url = `https://graph.facebook.com/${apiVersion}/me/businesses?fields=id,name,owned_whatsapp_business_accounts{id,name,phone_numbers{id,display_phone_number,verified_name,quality_rating,status}},client_whatsapp_business_accounts{id,name,phone_numbers{id,display_phone_number,verified_name,quality_rating,status}}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${userToken}` },
      signal: AbortSignal.timeout(15000)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error?.message || `Erro ao buscar contas WhatsApp via Facebook Login (HTTP ${resp.status})`);
    }

    for (const biz of data?.data || []) {
      for (const waba of biz?.owned_whatsapp_business_accounts?.data || []) {
        addPhones(waba, biz);
      }
      for (const waba of biz?.client_whatsapp_business_accounts?.data || []) {
        addPhones(waba, biz);
      }
    }

    return discovered;
  }

  /**
   * Processa onboarding via Facebook Login / WhatsApp Embedded Signup v4
   */
  async processarFacebookAuth(payload = {}) {
    const meta = this.getMetaConfig();
    const {
      authType = 'embedded_signup',
      userId,
      userName,
      userEmail,
      userPicture,
      phoneNumberId,
      wabaId,
      businessId,
      displayPhoneNumber,
      verifiedName,
      accessToken,
      code,
      appId,
      configId,
      isCoexistence,
      onboardingMode,
      embeddedEvent
    } = payload;

    if (authType === 'embedded_signup') {
      if (embeddedEvent === 'CANCEL' || embeddedEvent === 'ERROR') {
        return {
          sucesso: false,
          erro: 'Onboarding cancelado ou encerrado com erro na Meta.'
        };
      }
      if (!wabaId && !phoneNumberId) {
        return {
          sucesso: false,
          erro: 'Onboarding incompleto: nenhuma WABA ou número de WhatsApp foi selecionado na Meta.'
        };
      }
    }

    const effectiveAppId = (appId || meta.appId || '').trim();
    const effectiveAppSecret = (meta.appSecret || '').trim();
    const apiVersion = meta.apiVersion || 'v24.0';

    const coexistenceFlag = Boolean(
      isCoexistence ||
      onboardingMode === 'coexistence' ||
      embeddedEvent === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'
    );

    const onboardingDetails = {
      tokenExchanged: false,
      phoneResolvedFromWaba: false,
      webhookSubscribed: false,
      contactsSynced: false,
      historySynced: false,
      warnings: []
    };

    // 1. Trocar authorization code OAuth por access_token se META_APP_SECRET estiver disponível
    let exchangedToken = '';
    if (code && !accessToken) {
      if (effectiveAppId && effectiveAppSecret) {
        try {
          const tokenUrl = new URL(`https://graph.facebook.com/${apiVersion}/oauth/access_token`);
          tokenUrl.searchParams.set('client_id', effectiveAppId);
          tokenUrl.searchParams.set('client_secret', effectiveAppSecret);
          tokenUrl.searchParams.set('code', String(code));

          const tokenRes = await fetch(tokenUrl.toString(), { method: 'GET', signal: AbortSignal.timeout(15000) });
          const tokenData = await tokenRes.json().catch(() => ({}));
          if (tokenRes.ok && tokenData?.access_token) {
            exchangedToken = String(tokenData.access_token);
            onboardingDetails.tokenExchanged = true;
          } else {
            onboardingDetails.warnings.push(
              `Falha na troca do code OAuth: ${tokenData?.error?.message || `HTTP ${tokenRes.status}`}`
            );
          }
        } catch (err) {
          onboardingDetails.warnings.push(`Erro ao trocar code OAuth: ${err.message}`);
        }
      } else {
        onboardingDetails.warnings.push(
          'META_APP_SECRET não configurado: a troca automática do code OAuth pelo token ficará pendente (usando token já configurado se houver).'
        );
      }
    }

    const userSuppliedToken = (exchangedToken || accessToken || '').trim();
    const effectiveToken = userSuppliedToken || (meta.accessToken || '').trim();

    let phonesToPersist = [];

    // 2A. Facebook Login simples: descobre números disponíveis nas WABAs do usuário
    if (authType === 'facebook_login' && !phoneNumberId && !wabaId) {
      if (!effectiveToken) {
        return {
          sucesso: false,
          erro: 'Token do Facebook não retornado para consultar números de WhatsApp.'
        };
      }
      try {
        phonesToPersist = await this.discoverWhatsappNumbersFromUserToken(effectiveToken, apiVersion);
        if (phonesToPersist.length === 0) {
          onboardingDetails.warnings.push(
            'Login realizado, mas nenhum número de WhatsApp Business foi retornado nas contas vinculadas a este perfil do Facebook.'
          );
        }
      } catch (err) {
        return { sucesso: false, erro: err.message };
      }
    } else {
      // 2B. Embedded Signup ou seleção direta de phoneNumberId/wabaId
      let resolvedPhoneId = phoneNumberId ? String(phoneNumberId).trim() : '';
      let resolvedDisplay = displayPhoneNumber || '';
      let resolvedVerified = verifiedName || '';

      if (!resolvedPhoneId && wabaId && effectiveToken) {
        try {
          const phonesRes = await fetch(
            `https://graph.facebook.com/${apiVersion}/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating,status`,
            { headers: { Authorization: `Bearer ${effectiveToken}` }, signal: AbortSignal.timeout(15000) }
          );
          const phonesData = await phonesRes.json().catch(() => ({}));
          if (phonesRes.ok && Array.isArray(phonesData?.data) && phonesData.data.length > 0) {
            onboardingDetails.phoneResolvedFromWaba = true;
            for (const p of phonesData.data) {
              if (!p?.id) continue;
              phonesToPersist.push({
                phoneNumberId: String(p.id),
                displayPhoneNumber: p.display_phone_number || '',
                verifiedName: p.verified_name || '',
                qualityRating: p.quality_rating || '',
                status: p.status || 'active',
                wabaId: String(wabaId),
                businessId: businessId ? String(businessId) : ''
              });
            }
          } else if (!phonesRes.ok) {
            onboardingDetails.warnings.push(
              `Não foi possível consultar números da WABA: ${phonesData?.error?.message || `HTTP ${phonesRes.status}`}`
            );
          }
        } catch (err) {
          onboardingDetails.warnings.push(`Erro ao consultar WABA: ${err.message}`);
        }
      }

      if (phonesToPersist.length === 0 && resolvedPhoneId) {
        if (effectiveToken && (!resolvedDisplay || !resolvedVerified)) {
          try {
            const infoRes = await fetch(
              `https://graph.facebook.com/${apiVersion}/${resolvedPhoneId}?fields=display_phone_number,verified_name,quality_rating,status`,
              { headers: { Authorization: `Bearer ${effectiveToken}` }, signal: AbortSignal.timeout(15000) }
            );
            const infoData = await infoRes.json().catch(() => ({}));
            if (infoRes.ok) {
              resolvedDisplay = infoData.display_phone_number || resolvedDisplay;
              resolvedVerified = infoData.verified_name || resolvedVerified;
            }
          } catch { }
        }
        phonesToPersist.push({
          phoneNumberId: resolvedPhoneId,
          displayPhoneNumber: resolvedDisplay,
          verifiedName: resolvedVerified,
          wabaId: wabaId ? String(wabaId) : '',
          businessId: businessId ? String(businessId) : ''
        });
      }
    }

    // 3. Inscrever webhook na(s) WABA(s) se Embedded Signup
    const targetWaba = wabaId || phonesToPersist[0]?.wabaId || '';
    if (targetWaba && effectiveToken && authType === 'embedded_signup') {
      try {
        const subRes = await fetch(
          `https://graph.facebook.com/${apiVersion}/${targetWaba}/subscribed_apps`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${effectiveToken}`,
              'Content-Type': 'application/json'
            },
            signal: AbortSignal.timeout(15000)
          }
        );
        const subData = await subRes.json().catch(() => ({}));
        if (subRes.ok && subData?.success !== false) {
          onboardingDetails.webhookSubscribed = true;
        } else {
          onboardingDetails.warnings.push(
            `Falha ao inscrever webhook na WABA: ${subData?.error?.message || `HTTP ${subRes.status}`}`
          );
        }
      } catch (err) {
        onboardingDetails.warnings.push(`Erro ao inscrever webhook na WABA: ${err.message}`);
      }
    }

    const resolvedMode = authType === 'system_user'
      ? 'system_user'
      : (coexistenceFlag ? 'coexistence' : 'standard');

    // 4. Persistir conta(s) e atualizar configuração ativa
    for (const item of phonesToPersist) {
      dbService.upsertWhatsappAccount({
        phoneNumberId: item.phoneNumberId,
        wabaId: item.wabaId || targetWaba || '',
        businessId: item.businessId || businessId || '',
        displayPhoneNumber: item.displayPhoneNumber || '',
        verifiedName: item.verifiedName || '',
        qualityRating: item.qualityRating || '',
        status: item.status || 'active',
        accessToken: userSuppliedToken || '',
        userId: userId || '',
        userName: userName || item.verifiedName || 'WhatsApp Business Integrado',
        userEmail: userEmail || '',
        userPicture: userPicture || '',
        isCoexistence: coexistenceFlag,
        onboardingMode: resolvedMode,
        authType,
        tokenExchanged: onboardingDetails.tokenExchanged,
        webhookSubscribed: onboardingDetails.webhookSubscribed,
        syncWarnings: onboardingDetails.warnings
      });
    }

    const primaryPhone = phonesToPersist[0];
    const configPatch = {};
    if (effectiveAppId) configPatch.metaAppId = effectiveAppId;
    if (configId && String(configId).trim()) configPatch.metaConfigId = String(configId).trim();
    if (primaryPhone?.phoneNumberId) {
      configPatch.metaPhoneNumberId = primaryPhone.phoneNumberId;
      if (primaryPhone.wabaId) configPatch.metaWabaId = primaryPhone.wabaId;
      if (primaryPhone.businessId) configPatch.metaBusinessId = primaryPhone.businessId;
    }
    if (userSuppliedToken) {
      configPatch.metaAccessToken = userSuppliedToken;
    }
    if (Object.keys(configPatch).length > 0 && dbService.saveConfig) {
      dbService.saveConfig(configPatch);
    }

    // 5. Se modo Coexistência ativo, solicita sync de contatos e histórico (até 6 meses)
    if (coexistenceFlag && primaryPhone?.phoneNumberId && effectiveToken) {
      const syncRes = await this.triggerCoexistenceSync(primaryPhone.phoneNumberId, effectiveToken);
      onboardingDetails.contactsSynced = Boolean(syncRes.contactsSynced);
      onboardingDetails.historySynced = Boolean(syncRes.historySynced);
      if (Array.isArray(syncRes.warnings) && syncRes.warnings.length > 0) {
        onboardingDetails.warnings.push(...syncRes.warnings);
      }
    }

    return {
      sucesso: true,
      onboardingDetails,
      discoveredCount: phonesToPersist.length,
      ...this.getPublicAuthState()
    };
  }

  async selectActiveAccount(phoneNumberId) {
    const hub = this.getHubConfig();
    if (hub.enabled) {
      const resp = await fetch(`${hub.hubUrl}/api/hub/v1/accounts/select`, {
        method: 'POST',
        headers: this.buildHubHeaders(hub, { headers: { 'Content-Type': 'application/json' } }),
        body: JSON.stringify({ phoneNumberId }),
        signal: AbortSignal.timeout(10000)
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.success) {
        return { sucesso: false, erro: data.error || 'Falha ao alternar número no Hub.' };
      }
      return {
        sucesso: true,
        ...(await this.getPublicAuthStateAsync())
      };
    }

    const pid = String(phoneNumberId || '').trim();
    const accounts = dbService.getWhatsappAccounts ? dbService.getWhatsappAccounts() : [];
    const found = accounts.find(a => String(a.phoneNumberId) === pid);
    if (!found) {
      return { sucesso: false, erro: 'Número não encontrado nas contas vinculadas.' };
    }
    const patch = {
      metaPhoneNumberId: found.phoneNumberId,
      metaWabaId: found.wabaId || '',
      metaBusinessId: found.businessId || ''
    };
    if (found.accessToken) {
      patch.metaAccessToken = found.accessToken;
    }
    dbService.saveConfig(patch);
    return {
      sucesso: true,
      ...this.getPublicAuthState()
    };
  }

  async disconnectAccount(phoneNumberId) {
    const hub = this.getHubConfig();
    if (hub.enabled) {
      const resp = await fetch(
        `${hub.hubUrl}/api/hub/v1/accounts/${encodeURIComponent(phoneNumberId)}`,
        {
          method: 'DELETE',
          headers: this.buildHubHeaders(hub),
          signal: AbortSignal.timeout(10000)
        }
      );
      const data = await resp.json().catch(() => ({}));
      return {
        sucesso: Boolean(data.success !== false),
        removido: Boolean(data.removed),
        ...(await this.getPublicAuthStateAsync())
      };
    }

    const removed = dbService.deleteWhatsappAccount ? dbService.deleteWhatsappAccount(phoneNumberId) : false;
    return {
      sucesso: true,
      removido: removed,
      ...this.getPublicAuthState()
    };
  }
}

module.exports = new MetaWhatsAppService();
