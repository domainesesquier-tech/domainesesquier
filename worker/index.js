import { rediger } from "./redaction.js";
import { lireFiche } from "./rooming.js";
// ============================================================
// Domaine Sesquier — Cloudflare Worker (Supabase backend)
// ============================================================

function corsHeaders(env = {}, requestOrigin = "") {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const isLocalhost = /^https?:\/\/localhost(:\d+)?$/.test(requestOrigin);
  const origin = (allowed.includes(requestOrigin) || isLocalhost) ? requestOrigin : (allowed[0] || "*");
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With",
    "Access-Control-Max-Age": "86400",
  };
}

function json(body, status = 200, env = {}, requestOrigin = "") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(env, requestOrigin),
    },
  });
}

// ── Supabase helpers ────────────────────────────────────────

// La clé anon identifie le projet (apikey). L'autorisation, elle, porte le
// jeton de l'utilisateur connecté (env.USER_JWT, posé par le handler pour
// la requête en cours) : c'est ce qui permet à RLS de filtrer côté base.
// Sans utilisateur (routes publiques), on retombe sur le rôle anon.
// ── BAC À SABLE (copie de travail V2, READ_ONLY=true) ──────────────
// Les écritures sur les dossiers et le calendrier sont gardées en mémoire
// dans le Worker local (effacées au redémarrage) ; les lectures renvoient
// les vraies données de la base, complétées par ces modifications.
// Rien n'est jamais écrit dans Supabase.
const SANDBOX = {
  reservations: new Map(), planning: new Map(),
  deleted: { reservations: new Set(), planning: new Set() },
  numero: 900,
};

// Sur Cloudflare, la mémoire n'est pas partagée entre requêtes : si le KV SANDBOX_KV est lié
// (worker de test), l'état du bac à sable y est relu et réécrit à chaque appel.
async function loadSandbox(env) {
  if (!env.SANDBOX_KV) return;
  const st = await env.SANDBOX_KV.get("state", "json");
  if (!st) return;
  SANDBOX.reservations = new Map(st.reservations); SANDBOX.planning = new Map(st.planning);
  SANDBOX.deleted = { reservations: new Set(st.deleted.reservations), planning: new Set(st.deleted.planning) };
  SANDBOX.numero = st.numero;
}
async function saveSandbox(env) {
  if (!env.SANDBOX_KV) return;
  await env.SANDBOX_KV.put("state", JSON.stringify({
    reservations: [...SANDBOX.reservations], planning: [...SANDBOX.planning],
    deleted: { reservations: [...SANDBOX.deleted.reservations], planning: [...SANDBOX.deleted.planning] },
    numero: SANDBOX.numero,
  }));
}

async function sbFetch(env, path, init = {}) {
  return env.READ_ONLY === "true" ? sandboxFetch(env, path, init) : sbFetchReal(env, path, init);
}

async function sandboxFetch(env, path, init = {}) {
  const method = (init.method || "GET").toUpperCase();
  await loadSandbox(env);
  const res = await sandboxFetchMem(env, path, init, method);
  if (method !== "GET") await saveSandbox(env);
  return res;
}

async function sandboxFetchMem(env, path, init, method) {
  if (path.startsWith("/rpc/next_doc_number")) return ++SANDBOX.numero;
  if (path.startsWith("/rpc/public_lead_convertir")) {
    const b = JSON.parse(init.body || "{}");
    for (const [k, r] of SANDBOX.reservations) {
      if (["lead · partiel", "lead · estimation"].includes(r.suivi_source) && String(r.email).toLowerCase() === String(b.p_email).toLowerCase()) SANDBOX.reservations.delete(k);
    }
    return null;
  }
  if (path.startsWith("/rpc/public_lead")) {
    const p = JSON.parse(init.body || "{}").p || {};
    const old = SANDBOX.reservations.get(String(p.id));
    if (old && !(String(old.suivi_source).startsWith("lead · ") && String(old.email).toLowerCase() === String(p.email).toLowerCase())) return null;
    const { estimation_ht, segment, ...row } = p;
    SANDBOX.reservations.set(String(p.id), { ...(old || {}), ...row, statut: "à traiter", created_at: old?.created_at || new Date().toISOString(), __new: true });
    return null;
  }
  if (path.startsWith("/rpc/public_demande")) {
    const p = JSON.parse(init.body || "{}").p || {};
    const pid = crypto.randomUUID();
    SANDBOX.planning.set(pid, {
      id: pid, nom: p.nom_client, type: { groupe: "Week-end privé", mariage: "Mariage" }[p.segment] || "Séminaire", date_arrivee: p.date_arrivee, date_depart: p.date_depart,
      statut: "Demandé", nb_personnes: p.nombre_de_personnes, montant: p.estimation_ht || null,
      notes: "Demande reçue via le questionnaire du site", contact_tel: p.telephone, __new: true,
    });
    const { estimation_ht, segment, ...row } = p;
    SANDBOX.reservations.set(String(p.id), { ...row, statut: "à traiter", planning_id: pid, created_at: new Date().toISOString(), __new: true });
    return null;
  }
  const m = path.match(/^\/(reservations|planning)(\?|$)/);
  if (!m) {
    if (method === "GET" || path.startsWith("/rpc/public_")) return sbFetchReal(env, path, init);
    throw new Error("Copie V2 : cette écriture n'est pas disponible dans le bac à sable.");
  }
  const table = m[1], store = SANDBOX[table], del = SANDBOX.deleted[table];
  const idm = path.match(/[?&]id=eq\.([^&]+)/);
  const id = idm ? decodeURIComponent(idm[1]) : null;

  if (method === "GET") {
    let rows = (await sbFetchReal(env, path, init)) || [];
    rows = rows.filter(r => !del.has(String(r.id))).map(r => store.has(String(r.id)) ? { ...r, ...store.get(String(r.id)) } : r);
    const ids = new Set(rows.map(r => String(r.id)));
    for (const [k, r] of store) if (r.__new && !ids.has(k) && !del.has(k) && (!id || k === id)) rows.unshift(r);
    return rows;
  }
  if (method === "POST") {
    const body = JSON.parse(init.body || "{}");
    const row = { created_at: new Date().toISOString(), ...body, __new: true };
    if (!row.id) row.id = crypto.randomUUID();
    store.set(String(row.id), row);
    return [row];
  }
  if (method === "PATCH") {
    let base = store.get(id);
    if (!base) {
      const real = await sbFetchReal(env, `/${table}?id=eq.${encodeURIComponent(id)}`);
      if (!real || !real.length) return [];
      base = real[0];
    }
    const row = { ...base, ...JSON.parse(init.body || "{}") };
    store.set(id, row);
    return [row];
  }
  if (method === "DELETE") { store.delete(id); del.add(id); return null; }
  return null;
}

async function sbFetchReal(env, path, init = {}) {
  const url = `${env.SUPABASE_URL}/rest/v1${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      "apikey": env.SUPABASE_ANON_KEY,
      "Authorization": `Bearer ${env.USER_JWT || env.SUPABASE_ANON_KEY}`,
      "Content-Type": "application/json",
      "Prefer": "return=representation",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || `Supabase error (${res.status})`;
    throw new Error(msg);
  }
  return data;
}

// Génère un ID de type Airtable (crypto-safe) pour les nouvelles réservations
function newRecId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  let s = 'rec';
  for (let i = 0; i < 14; i++) s += chars[bytes[i] % chars.length];
  return s;
}

// ── Conversion Supabase row → Airtable record ───────────────

function rowToRecord(row) {
  return {
    id: row.id,
    fields: {
      'Nom client':               row.nom_client,
      'Entreprise':               row.entreprise,
      'Prénom contact':           row.prenom_contact,
      'Nom contact':              row.nom_contact,
      'Email':                    row.email,
      'Téléphone':                row.telephone,
      'Type':                     row.type,
      'Statut':                   row.statut,
      'Date arrivée':             row.date_arrivee,
      'Date départ':              row.date_depart,
      'Nombre de personnes':      row.nombre_de_personnes,
      'Nb personnes':             row.nombre_de_personnes,
      'Option draps':             row.option_draps,
      'Option ménage':            row.option_menage,
      'Repas petit-déjeuner':     row.repas_petit_dej,
      'Repas déjeuner':           row.repas_dejeuner,
      'Repas dîner':              row.repas_diner,
      'Qté collation':            row.qte_collation,
      'Montant Hébergement HT':   row.montant_hebergement_ht,
      'Montant Repas HT':         row.montant_repas_ht,
      'Montant Options HT':       row.montant_options_ht,
      'Message':                  row.message,
      'Budget estimé':            row.budget_estime,
      'Details JSON':             row.details_json,
      'DOSSIER JSON':             row.dossier_json,
      'Timeline JSON':            row.timeline_json,
      'Rooming JSON':             row.rooming_json,
      'DEROULE JSON':             row.deroule_json,
      'Notes':                    row.notes,
      'Motif refus':              row.motif_refus,
      'Motif refus détail':       row.motif_refus_detail,
      'Suivi Source':             row.suivi_source,
      'Suivi Décideur':           row.suivi_decideur,
      'Suivi Date devis':         row.suivi_date_devis,
      'Suivi Probabilité':        row.suivi_probabilite,
      'Suivi Date relance':       row.suivi_date_relance,
      'Suivi Prochaine action':   row.suivi_prochaine_action,
      'Suivi Log':                row.suivi_log,
      'est_archive':              row.est_archive,
      'Acompte Payé':             row.acompte_paye,
      'Espace clé':               row.espace_cle,
      'Espace JSON':              row.espace_json,   // lecture seule : écrit uniquement par l'espace client
      'Acompte Montant':          row.acompte_montant,
      'Created':                  row.created_at,
      'Updated':                  row.updated_at,
      'planning_id':              row.planning_id,
      'Température':              row.temperature,
      'Numeros JSON':             row.numeros_json,
    },
  };
}

// ── Conversion champs Airtable → colonnes Supabase ──────────

const FIELD_MAP = {
  'Nom client':               'nom_client',
  'Entreprise':               'entreprise',
  'Prénom contact':           'prenom_contact',
  'Nom contact':              'nom_contact',
  'Email':                    'email',
  'Téléphone':                'telephone',
  'Type':                     'type',
  'Statut':                   'statut',
  'Date arrivée':             'date_arrivee',
  'Date départ':              'date_depart',
  'Nombre de personnes':      'nombre_de_personnes',
  'Nb personnes':             'nombre_de_personnes',
  'Option draps':             'option_draps',
  'Option ménage':            'option_menage',
  'Repas petit-déjeuner':     'repas_petit_dej',
  'Repas déjeuner':           'repas_dejeuner',
  'Repas dîner':              'repas_diner',
  'Qté collation':            'qte_collation',
  'Montant Hébergement HT':   'montant_hebergement_ht',
  'Montant Repas HT':         'montant_repas_ht',
  'Montant Options HT':       'montant_options_ht',
  'Message':                  'message',
  'Budget estimé':            'budget_estime',
  'Details JSON':             'details_json',
  'DOSSIER JSON':             'dossier_json',
  'Timeline JSON':            'timeline_json',
  'Rooming JSON':             'rooming_json',
  'DEROULE JSON':             'deroule_json',
  'Notes':                    'notes',
  'Motif refus':              'motif_refus',
  'Motif refus détail':       'motif_refus_detail',
  'Suivi Source':             'suivi_source',
  'Suivi Décideur':           'suivi_decideur',
  'Suivi Date devis':         'suivi_date_devis',
  'Suivi Probabilité':        'suivi_probabilite',
  'Suivi Date relance':       'suivi_date_relance',
  'Suivi Prochaine action':   'suivi_prochaine_action',
  'Suivi Log':                'suivi_log',
  'est_archive':              'est_archive',
  'Acompte Payé':             'acompte_paye',
  'Espace clé':               'espace_cle',
  'Acompte Montant':          'acompte_montant',
  'planning_id':              'planning_id',
  'Température':              'temperature',
  'Numeros JSON':             'numeros_json',
};

function fieldsToRow(fields) {
  const row = {};
  for (const [airtableKey, value] of Object.entries(fields)) {
    const col = FIELD_MAP[airtableKey];
    if (col) row[col] = value;
  }
  return row;
}

// ── Pricing : row → Airtable record ────────────────────────

function pricingRowToRecord(row) {
  return {
    id: `price_${row.id}`,
    fields: {
      'Catégorie':          row.categorie,
      'Type':               row.type,
      'Intitulé':           row.intitule,
      'Unité':              row.unite,
      'PU':                 row.pu,
      'TVA % (auto)':       row.tva_pct,
      'Prix TTC (calculé)': row.prix_ttc,
      'Code':               row.code,
      'Condition':          row.condition,
      'Durée min nuits':    row.duree_min_nuits,
      'Durée max nuits':    row.duree_max_nuits,
      'Nb pers min':        row.nb_pers_min,
      'Nb pers max':        row.nb_pers_max,
    },
  };
}

// ── Planning : row → record ────────────────────────────────

function planningRowToRecord(row) {
  return {
    id: row.id,
    fields: {
      'Nom':          row.nom,
      'Type':         row.type,
      'Logements':    row.logements || [],
      'Date arrivée': row.date_arrivee,
      'Date départ':  row.date_depart,
      'Statut':       row.statut,
      'Nb personnes': row.nb_personnes,
      'Montant':      row.montant,
      'Notes':        row.notes,
      'Contact tél':  row.contact_tel,
      'Draps':        row.draps,
      'Archived at':     row.archived_at,
      'Statut original': row.statut_original,
      'Created':      row.created_at,
    },
  };
}

// ── Library : row → Airtable record ────────────────────────

function libraryRowToRecord(row) {
  return {
    id: `lib_${row.id}`,
    fields: {
      'Nom':         row.nom,
      'Description': row.description,
      'Catégorie':   row.categorie,
      'Prix HT':     row.prix_ht,
      'TVA':         row.tva,
      'Actif':       row.actif,
      'Type':        row.type || 'devis',
      'Heure':       row.heure,
      'Tag':         row.tag,
    },
  };
}

// ── Authentification ────────────────────────────────────────
// Routes accessibles sans session (liens publics ou pages publiques
// du site). Tout le reste exige un JWT Supabase valide.
const PUBLIC_ROUTES = [
  { path: "/api/health",                methods: ["GET"] },
  { path: "/api/public/disponibilites", methods: ["GET"] },
  { path: "/api/public/disponibilites.ics", methods: ["GET"] },
  { path: "/api/public/demande",        methods: ["POST"] },
  { path: "/api/public/lead",           methods: ["POST"] },
  // Espace client « Mon séjour » : la clé du lien (24 caractères) sert d'accès
  { path: "/api/public/sejour",         methods: ["GET"] },
  { path: "/api/public/sejour/signer",  methods: ["POST"] },
  { path: "/api/public/sejour/infos",   methods: ["POST"] },
];

// Ligne de reservations allégée pour la liste du tableau de bord (≈ 600 Ko → ≈ 150 Ko pour 84 dossiers)
function alleger(row) {
  let d = null;
  try { d = typeof row.dossier_json === "string" ? JSON.parse(row.dossier_json) : row.dossier_json; } catch (_) {}
  const fin = (d && d.financials) || {};
  const resume = d ? JSON.stringify({
    version: d.version, companyProfile: d.companyProfile, prixTTC: d.prixTTC, meta: d.meta, resume: true,
    financials: { totalHT: fin.totalHT, totalTTC: fin.totalTTC, totalTVA: fin.totalTVA, acompte30: fin.acompte30, solde: fin.solde, prixParPersonneHT: fin.prixParPersonneHT },
  }) : row.dossier_json;
  return { ...row, dossier_json: resume, deroule_json: row.deroule_json ? "1" : null, rooming_json: null, timeline_json: null };
}

function isPublicRoute(pathname, method) {
  return PUBLIC_ROUTES.some(r => r.path === pathname && r.methods.includes(method));
}

function bearerToken(request) {
  const authHeader = request.headers.get("Authorization") || "";
  return authHeader.replace(/^Bearer\s+/i, "").trim();
}

// Valide le token envoyé par le front (Authorization: Bearer <jwt>) en
// interrogeant Supabase Auth. Renvoie l'utilisateur si le token est
// valide et non expiré, sinon null.
async function verifyUser(token, env) {
  if (!token) return null;
  try {
    const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: {
        "apikey": env.SUPABASE_ANON_KEY,
        "Authorization": `Bearer ${token}`,
      },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

// ============================================================
// HANDLER PRINCIPAL
// ============================================================

export default {
  async fetch(request, env, ctx) {
    const url           = new URL(request.url);
    const method        = request.method.toUpperCase();
    const requestOrigin = request.headers.get("Origin") || "";

    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
      return json({ error: { message: "SUPABASE_URL or SUPABASE_ANON_KEY missing." } }, 500, env, requestOrigin);
    }

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, requestOrigin) });
    }

    // Session utilisateur : si un jeton valide est présent, il est transmis
    // à Supabase pour toute la requête (RLS filtre alors sur l'utilisateur).
    // `env` est recopié pour CETTE requête uniquement — pas d'état partagé
    // entre requêtes concurrentes.
    const token = bearerToken(request);
    const user  = token ? await verifyUser(token, env) : null;
    if (user) env = { ...env, USER_JWT: token };

    // Toute route non listée dans PUBLIC_ROUTES exige une session valide.
    // AUTH_ENFORCED=false ne sert qu'à la bascule sans coupure (déploiement
    // via `--var AUTH_ENFORCED:false`) ; par défaut, l'accès est verrouillé.
    const enforced = env.AUTH_ENFORCED !== "false";
    if (enforced && !user && !isPublicRoute(url.pathname, method)) {
      return json({ error: { message: "Authentification requise" } }, 401, env, requestOrigin);
    }

    // Routes publiques d'écriture (questionnaire, leads, espace client) : 10 requêtes par minute et par adresse IP
    // (binding LIMITE_PUBLIC de wrangler.toml ; absent en dev/staging → pas de limite)
    if (method === "POST" && url.pathname.startsWith("/api/public/") && !user && env.LIMITE_PUBLIC) {
      const ip = request.headers.get("CF-Connecting-IP") || "inconnue";
      const { success } = await env.LIMITE_PUBLIC.limit({ key: `${url.pathname}:${ip}` });
      if (!success) return json({ error: { message: "Trop de demandes en peu de temps, réessayez dans une minute." } }, 429, env, requestOrigin);
    }

    // Copie de travail V2 : READ_ONLY=true → dossiers et calendrier en bac à sable (mémoire),
    // toute autre écriture est refusée. Rien n'est jamais écrit dans la base de production.
    const SANDBOX_ROUTES = ["/api/reservations", "/api/planning", "/api/next-number", "/api/public/demande", "/api/public/lead", "/api/ia/redaction", "/api/relance"];
    if (env.READ_ONLY === "true" && method !== "GET" && method !== "OPTIONS" && !SANDBOX_ROUTES.some(r => url.pathname.startsWith(r))) {
      return json({ error: { message: "Copie V2 en lecture seule : aucune écriture en base." } }, 403, env, requestOrigin);
    }

    try {

      // ── HEALTH ─────────────────────────────────────────────
      if (url.pathname === "/api/health" && method === "GET") {
        return json({ ok: true, backend: "supabase" }, 200, env, requestOrigin);
      }

      // ── RESERVATIONS ───────────────────────────────────────
      if (url.pathname === "/api/reservations" && method === "GET") {
        const id = url.searchParams.get("id");
        if (id) {
          const rows = await sbFetch(env, `/reservations?id=eq.${encodeURIComponent(id)}`);
          if (!rows.length) return json({ error: { message: "Not found" } }, 404, env, requestOrigin);
          return json({ records: [rowToRecord(rows[0])] }, 200, env, requestOrigin);
        }
        const rows = await sbFetch(env, `/reservations?order=created_at.desc`);
        // ?vue=liste (liste du tableau de bord) : devis réduit à ses totaux, sans déroulé, rooming ni ancien journal ;
        // le dossier complet est relu par ?id= à son ouverture
        const allege = url.searchParams.get("vue") === "liste";
        return json({ records: rows.map(r => rowToRecord(allege ? alleger(r) : r)) }, 200, env, requestOrigin);
      }

      if (url.pathname === "/api/reservations" && method === "POST") {
        const body   = await request.json().catch(() => ({}));
        const fields = body?.fields;
        if (!fields) return json({ error: { message: "{ fields } requis" } }, 400, env, requestOrigin);
        const row = { id: newRecId(), ...fieldsToRow(fields) };
        const result = await sbFetch(env, `/reservations`, {
          method: "POST",
          body: JSON.stringify(row),
        });
        const saved = Array.isArray(result) ? result[0] : result;
        return json(rowToRecord(saved), 201, env, requestOrigin);
      }

      if (url.pathname === "/api/reservations" && method === "PATCH") {
        const body = await request.json().catch(() => ({}));
        if (!body.id || !body.fields) return json({ error: { message: "{ id, fields } requis" } }, 400, env, requestOrigin);
        const row = fieldsToRow(body.fields);
        if (Object.keys(row).length === 0) return json({ error: { message: "Aucun champ valide à mettre à jour" } }, 400, env, requestOrigin);
        const result = await sbFetch(env, `/reservations?id=eq.${encodeURIComponent(body.id)}`, {
          method: "PATCH",
          body: JSON.stringify(row),
        });
        const saved = Array.isArray(result) ? result[0] : result;
        if (!saved) return json({ error: { message: `Record '${body.id}' introuvable` } }, 404, env, requestOrigin);
        return json(rowToRecord(saved), 200, env, requestOrigin);
      }

      if (url.pathname.startsWith("/api/reservations") && method === "DELETE") {
        // 1. Query param (source prioritaire — toujours fiable)
        let id = url.searchParams.get("id");

        // 2. URL path /api/reservations/:id
        if (!id) {
          const parts = url.pathname.split("/").filter(Boolean);
          const lastPart = parts[parts.length - 1];
          if (lastPart && lastPart !== "reservations") id = lastPart;
        }

        // 3. Body JSON — dernier recours (navigateurs peuvent stripper le body sur DELETE)
        if (!id) {
          const body = await request.json().catch(() => ({}));
          id = body.id || null;
        }

        if (!id) return json({ error: { message: "ID requis (?id= en query param)" } }, 400, env, requestOrigin);
        await sbFetch(env, `/reservations?id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
        return json({ deleted: true, id }, 200, env, requestOrigin);
      }

      // ── PRICING ────────────────────────────────────────────
      if (url.pathname === "/api/pricing" && method === "GET") {
        const rows = await sbFetch(env, `/politique_tarifaire?order=id.asc`);
        return json({ records: rows.map(pricingRowToRecord) }, 200, env, requestOrigin);
      }

      // ── ARCHIVES ──────────────────────────────────────────
      if (url.pathname === "/api/archives" && method === "GET") {
        const rows = await sbFetch(env, `/planning?statut=eq.Archivé&order=archived_at.desc`);
        return json({ records: rows.map(planningRowToRecord) }, 200, env, requestOrigin);
      }

      // ── PLANNING (table dédiée) ────────────────────────────
      // ── RELANCE : envoi direct depuis l'onglet Suivi (script Google NOTIF_URL, action « relance », 16/11/2026) ──
      // L'adresse vient de la base (jamais du navigateur), le texte est celui relu par Waël.
      // Le script envoie depuis contact@ avec la signature Gmail, dans le fil du devis s'il le trouve ;
      // brouillon: true → brouillon Gmail au lieu de l'envoi (le tableau de bord l'ouvre).
      if (url.pathname === "/api/relance" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const texte = String(body.texte || "").trim().slice(0, 5000);
        if (!body.id || !texte) return json({ error: { message: "{ id, texte } requis" } }, 400, env, requestOrigin);
        const rows = await sbFetch(env, `/reservations?id=eq.${encodeURIComponent(body.id)}&select=email`);
        const email = String((Array.isArray(rows) && rows[0] && rows[0].email) || "").trim();
        if (!email) return json({ error: { message: "Pas d'adresse e-mail sur ce dossier" } }, 404, env, requestOrigin);
        // Envoi du devis : PDF généré par le tableau de bord, joint par le script Google
        let pj = null;
        if (body.pieceJointe) {
          const nom = String(body.pieceJointe.nom || ""), b64 = String(body.pieceJointe.base64 || "");
          if (!/^[\w.-]{1,150}\.pdf$/i.test(nom) || !b64 || b64.length > 24000000 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) {
            return json({ error: { message: "Pièce jointe refusée (un PDF de 18 Mo maximum)" } }, 400, env, requestOrigin);
          }
          pj = { nom, base64: b64 };
        }
        if (env.READ_ONLY === "true") return json({ ok: true, simulation: true, brouillon: !!body.brouillon, fil: false, email, pieceJointe: pj ? pj.nom : null }, 200, env, requestOrigin);
        if (!env.NOTIF_URL || !env.RELANCE_CLE) return json({ error: { message: "Envoi non configuré (secrets NOTIF_URL et RELANCE_CLE)" } }, 503, env, requestOrigin);
        const r = await fetch(env.NOTIF_URL, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "relance", cle: env.RELANCE_CLE, email, sujet: String(body.sujet || "").slice(0, 200), texte, brouillon: !!body.brouillon, pj }),
        });
        const out = await r.json().catch(() => null);
        if (!out || !out.ok) return json({ error: { message: (out && out.erreur) || `Script Google : réponse ${r.status}` } }, 502, env, requestOrigin);
        return json({ ...out, email }, 200, env, requestOrigin);
      }

      // ── JOURNAL UNIQUE (table evenements, migrations/2026-11_consolidation_1.sql) ──
      // GET ?dossier=<id> → { evenements: [...] } du plus récent au plus ancien ; sans ?dossier → tout le journal (ordre chronologique)
      // POST { dossier_id, detail, type? } → type déduit du texte par la base si absent
      if (url.pathname === "/api/evenements" && method === "GET") {
        const id = url.searchParams.get("dossier");
        const rows = await sbFetch(env, id ? `/evenements?dossier_id=eq.${encodeURIComponent(id)}&order=quand.desc&limit=500`
          : `/evenements?select=id,dossier_id,quand,type,detail&order=quand.asc&limit=10000`);
        return json({ evenements: Array.isArray(rows) ? rows : [] }, 200, env, requestOrigin);
      }
      if (url.pathname === "/api/evenements" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const detail = String(body.detail || "").trim().slice(0, 5000);
        if (!body.dossier_id || !detail) return json({ error: { message: "{ dossier_id, detail } requis" } }, 400, env, requestOrigin);
        const TYPES = ["creation", "statut", "devis_envoye", "relance", "relance_signature", "mail_brochure", "signature", "paiement", "note"];
        const row = { dossier_id: String(body.dossier_id), detail, type: TYPES.includes(body.type) ? body.type : "auto" };
        const out = await sbFetch(env, `/evenements`, { method: "POST", body: JSON.stringify(row) });
        return json({ evenement: Array.isArray(out) ? out[0] : out }, 201, env, requestOrigin);
      }

      // ── MÉNAGE : lits et occupants lus dans les fiches rooming (Google Sheets) ──
      // ?ids=<id planning>,… → { rooming: { <id planning>: { gites } | { erreur } } }
      if (url.pathname === "/api/menage/rooming" && method === "GET") {
        const ids = [...new Set((url.searchParams.get("ids") || "").split(","))]
          .map(s => s.trim()).filter(s => /^[A-Za-z0-9_-]{1,64}$/.test(s)).slice(0, 30);
        const rooming = {};
        if (ids.length) {
          const rows = await sbFetch(env, `/reservations?planning_id=in.(${ids.join(",")})&select=planning_id,rooming_json`);
          await Promise.all((Array.isArray(rows) ? rows : []).map(async row => {
            let rj = row.rooming_json;
            if (typeof rj === "string") { try { rj = JSON.parse(rj); } catch (_) { rj = null; } }
            if (row.planning_id && rj && rj.lienSheet) rooming[row.planning_id] = await lireFiche(rj.lienSheet);
          }));
        }
        return json({ rooming }, 200, env, requestOrigin);
      }

      if (url.pathname === "/api/planning" && method === "GET") {
        const id   = url.searchParams.get("id");
        const mois = url.searchParams.get("mois");

        if (id) {
          const rows = await sbFetch(env, `/planning?id=eq.${encodeURIComponent(id)}`);
          if (!rows.length) return json({ error: { message: "Not found" } }, 404, env, requestOrigin);
          return json({ record: planningRowToRecord(rows[0]) }, 200, env, requestOrigin);
        }

        let path = `/planning?order=date_arrivee.asc`;
        if (mois && /^\d{4}-\d{2}$/.test(mois)) {
          const [year, month] = mois.split("-").map(Number);
          const firstDay  = `${year}-${String(month).padStart(2,"0")}-01`;
          const nextFirst = new Date(Date.UTC(year, month, 1)).toISOString().split("T")[0];
          path = `/planning?date_arrivee=lt.${nextFirst}&date_depart=gt.${firstDay}&order=date_arrivee.asc`;
        }
        const rows = await sbFetch(env, path);
        return json({ records: rows.map(planningRowToRecord) }, 200, env, requestOrigin);
      }

      if (url.pathname === "/api/planning" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (!body.fields) return json({ error: { message: "{ fields } requis" } }, 400, env, requestOrigin);
        const f = body.fields;
        const row = {
          nom:          f['Nom']          || f.nom          || "",
          type:         f['Type']         || f.type         || "",
          logements:    f['Logements']    || f.logements    || [],
          date_arrivee: f['Date arrivée'] || f.date_arrivee || null,
          date_depart:  f['Date départ']  || f.date_depart  || null,
          statut:       f['Statut']       || f.statut       || "Confirmé",
          nb_personnes: parseInt(f['Nb personnes'] || f.nb_personnes || 0, 10) || null,
          montant:      parseFloat(f['Montant'] || f.montant || 0) || null,
          notes:        f['Notes']        || f.notes        || null,
          contact_tel:  f['Contact tél']  || f.contact_tel  || null,
          draps:        f['Draps']        !== undefined ? Boolean(f['Draps'])  : (f.draps !== undefined ? Boolean(f.draps) : false),
        };
        const result = await sbFetch(env, `/planning`, { method: "POST", body: JSON.stringify(row) });
        const saved = Array.isArray(result) ? result[0] : result;
        if (!saved) return json({ error: { message: "Échec création planning" } }, 500, env, requestOrigin);
        return json({ record: planningRowToRecord(saved) }, 201, env, requestOrigin);
      }

      if (url.pathname === "/api/planning" && method === "PATCH") {
        const body = await request.json().catch(() => ({}));
        if (!body.id || !body.fields) return json({ error: { message: "{ id, fields } requis" } }, 400, env, requestOrigin);
        const f   = body.fields;
        const row = {};
        if (f['Nom']          !== undefined) row.nom          = f['Nom'];
        if (f['Type']         !== undefined) row.type         = f['Type'];
        if (f['Logements']    !== undefined) row.logements    = f['Logements'];
        if (f['Date arrivée'] !== undefined) row.date_arrivee = f['Date arrivée'];
        if (f['Date départ']  !== undefined) row.date_depart  = f['Date départ'];
        if (f['Statut']       !== undefined) row.statut       = f['Statut'];
        if (f['Nb personnes'] !== undefined) row.nb_personnes = parseInt(f['Nb personnes'], 10) || null;
        if (f['Montant']      !== undefined) row.montant      = parseFloat(f['Montant']) || null;
        if (f['Notes']        !== undefined) row.notes        = f['Notes'];
        if (f['Contact tél']  !== undefined) row.contact_tel  = f['Contact tél'];
        if (f['Draps']        !== undefined) row.draps        = Boolean(f['Draps']);
        if (f['Archived at']     !== undefined) row.archived_at     = f['Archived at'];
        if (f['Statut original'] !== undefined) row.statut_original = f['Statut original'];
        if (Object.keys(row).length === 0) return json({ error: { message: "Aucun champ valide à mettre à jour" } }, 400, env, requestOrigin);
        const result = await sbFetch(env, `/planning?id=eq.${encodeURIComponent(body.id)}`, {
          method: "PATCH", body: JSON.stringify(row),
        });
        const saved = Array.isArray(result) ? result[0] : result;
        if (!saved) return json({ error: { message: `Planning '${body.id}' introuvable` } }, 404, env, requestOrigin);
        return json({ record: planningRowToRecord(saved) }, 200, env, requestOrigin);
      }

      if (url.pathname === "/api/planning" && method === "DELETE") {
        let id = url.searchParams.get("id");
        if (!id) {
          try { const b = await request.json(); id = b?.id; } catch (_) {}
        }
        if (!id) return json({ error: { message: "id requis (query param ou body)" } }, 400, env, requestOrigin);
        await sbFetch(env, `/planning?id=eq.${encodeURIComponent(id)}`, { method: "DELETE" });
        return json({ deleted: true, id }, 200, env, requestOrigin);
      }

      // ── ROUTES PUBLIQUES (aucune session requise) ───────────
      // Volontairement minimales : seuls les champs strictement
      // nécessaires à l'affichage public sont renvoyés — jamais de
      // nom, téléphone, montant ou notes internes. Elles passent par
      // des fonctions SQL dédiées (public_disponibilites)
      // pour que les tables elles-mêmes restent fermées au rôle anon.

      // Calendrier public : disponibilités du mois, rien d'autre.
      if (url.pathname === "/api/public/disponibilites" && method === "GET") {
        const mois = url.searchParams.get("mois");
        let p_from = null, p_to = null;
        if (mois && /^\d{4}-\d{2}$/.test(mois)) {
          const [year, month] = mois.split("-").map(Number);
          p_from = `${year}-${String(month).padStart(2, "0")}-01`;
          p_to   = new Date(Date.UTC(year, month, 1)).toISOString().split("T")[0];
        }
        const rows = await sbFetch(env, `/rpc/public_disponibilites`, {
          method: "POST",
          body: JSON.stringify({ p_from, p_to }),
        }) || [];
        const records = rows.map(row => ({
          fields: {
            'Date arrivée': row.date_arrivee,
            'Date départ':  row.date_depart,
            'Statut':       row.statut,
            'Type':         row.type,
          },
        }));
        return json({ records }, 200, env, requestOrigin);
      }

      // Flux iCal des séjours confirmés (abonnement Google Agenda, Airbnb,
      // Booking…). Journées entières, DTEND exclusif = jour du départ ;
      // aucun nom ni type, seulement « Réservé ».
      if (url.pathname === "/api/public/disponibilites.ics" && method === "GET") {
        const debut = new Date(Date.now() - 180 * 86400000).toISOString().split("T")[0];
        const rows = await sbFetch(env, `/rpc/public_disponibilites`, {
          method: "POST",
          body: JSON.stringify({ p_from: debut, p_to: null }),
        }) || [];
        const sansAccent = s => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toLowerCase();
        const icsDate = d => d.replace(/-/g, "");
        const lendemain = d => new Date(Date.parse(d + "T00:00:00Z") + 86400000).toISOString().split("T")[0];
        const stamp = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
        const vus = {};
        const lignes = [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Domaine Sesquier//Disponibilites//FR",
          "CALSCALE:GREGORIAN",
          "METHOD:PUBLISH",
          "X-WR-CALNAME:Domaine Sesquier - Réservations",
          "X-WR-TIMEZONE:Europe/Paris",
        ];
        for (const row of rows) {
          if (sansAccent(row.statut) !== "confirme") continue;
          const arrivee = String(row.date_arrivee || "").slice(0, 10);
          let depart = String(row.date_depart || "").slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(arrivee)) continue;
          // Journée d'étude (départ = arrivée) ou départ manquant : un jour
          if (!/^\d{4}-\d{2}-\d{2}$/.test(depart) || depart <= arrivee) depart = lendemain(arrivee);
          const cle = `${icsDate(arrivee)}-${icsDate(depart)}`;
          vus[cle] = (vus[cle] || 0) + 1;
          lignes.push(
            "BEGIN:VEVENT",
            `UID:${cle}-${vus[cle]}@domainesesquier.com`,
            `DTSTAMP:${stamp}`,
            `DTSTART;VALUE=DATE:${icsDate(arrivee)}`,
            `DTEND;VALUE=DATE:${icsDate(depart)}`,
            "SUMMARY:Réservé",
            "TRANSP:OPAQUE",
            "END:VEVENT",
          );
        }
        lignes.push("END:VCALENDAR");
        return new Response(lignes.join("\r\n") + "\r\n", {
          status: 200,
          headers: {
            "Content-Type": "text/calendar; charset=utf-8",
            "Content-Disposition": 'inline; filename="domaine-sesquier.ics"',
            "Cache-Control": "public, max-age=900",
            ...corsHeaders(env, requestOrigin),
          },
        });
      }

      // Menu client : nom + dates + planning repas d'UN dossier précis
      // (l'id, aléatoire sur 14 caractères, sert de clé d'accès au lien).
      // ── QUESTIONNAIRE PUBLIC : nouvelle demande de devis ──
      // Données validées ici, insertion via la fonction SQL public_demande
      // (security definer) : le rôle anon n'a aucun accès direct aux tables.
      // Rédaction assistée par Claude (admin connecté uniquement)
      if (url.pathname === "/api/ia/redaction" && method === "POST") {
        const body = await request.json().catch(() => null);
        const out = await rediger(env, body);
        return json(out.data, out.status, env, requestOrigin);
      }

      if (url.pathname === "/api/public/demande" && method === "POST") {
        const raw = await request.text();
        if (raw.length > 20000) return json({ error: { message: "Demande trop volumineuse" } }, 413, env, requestOrigin);
        let p;
        try { p = JSON.parse(raw); } catch { return json({ error: { message: "JSON invalide" } }, 400, env, requestOrigin); }
        const c = p?.contact || {}, q = p?.reponses || {};
        const txt = (v, n = 200) => String(v ?? "").trim().slice(0, n);
        const iso = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : null;
        const nb = Math.max(0, Math.min(500, parseInt(q.participants, 10) || 0));
        // Saisie depuis le tableau de bord (Cactus, téléphone…) : reconnue à la session admin, pas à l'URL
        const interne = !!user;
        if (!interne) {
          // Anti-robot côté serveur : pot de miel et durée de remplissage (rejet silencieux),
          // puis Cloudflare Turnstile dès que le secret TURNSTILE_SECRET est posé.
          if (p.hp || (typeof p.duree === "number" && p.duree < 4000)) return json({ ok: true }, 201, env, requestOrigin);
          if (env.TURNSTILE_SECRET) {
            const verif = new FormData();
            verif.append("secret", env.TURNSTILE_SECRET);
            verif.append("response", txt(p.turnstile, 2048));
            const ip = request.headers.get("CF-Connecting-IP");
            if (ip) verif.append("remoteip", ip);
            const v = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: verif })
              .then(r => r.json()).catch(() => ({}));
            if (!v.success) return json({ error: { message: "Vérification anti-robot échouée, rechargez la page." } }, 400, env, requestOrigin);
          }
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(txt(c.email)) || !txt(c.nom) || !nb || !iso(q.dateArrivee)) {
          return json({ error: { message: "Champs requis manquants" } }, 400, env, requestOrigin);
        }
        // Planning au format attendu par la page devis (repas en nombre de personnes)
        const counts = (Array.isArray(p.planning) ? p.planning : []).slice(0, 30).map(j => ({
          petitDej: (+j.petitDej || 0) * nb, collationMatin: ((+j.collationMatin || 0) + (+j.accueil || 0)) * nb,
          dejeuner: (+j.dejeuner || 0) * nb, collationAprem: (+j.collationAprem || 0) * nb, diner: (+j.diner || 0) * nb,
        }));
        const seg = ["groupe", "mariage"].includes(p.segment) ? p.segment : "seminaire";
        const details = {
          type: seg === "seminaire" ? "pro" : "prive",
          source: "questionnaire",
          meals: { mode: q.restauration === "pension" ? "pension" : (q.restauration === "aucune" ? "libre" : "demi"), counts },
          questionnaire: { reponses: q, estimation: p.estimation || null, origine: txt(p.origine, 300) },
        };
        // Espace client créé dès la demande : même alphabet que nouvelleCleEspace() (index.html), tirage sans biais
        const alphaCle = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
        let cle = "";
        while (cle.length < 24) {
          for (const o of crypto.getRandomValues(new Uint8Array(32))) {
            if (o < 256 - (256 % alphaCle.length) && cle.length < 24) cle += alphaCle[o % alphaCle.length];
          }
        }
        const row = {
          id: newRecId(), espace_cle: cle,
          nom_client: txt(c.organisation) || `${txt(c.prenom)} ${txt(c.nom)}`.trim(),
          entreprise: txt(c.organisation) || null,
          prenom_contact: txt(c.prenom), nom_contact: txt(c.nom),
          email: txt(c.email), telephone: txt(c.telephone, 40),
          segment: seg,
          type: { seminaire: "Séminaire", groupe: "séjour de groupe", mariage: "mariage" }[seg],
          date_arrivee: iso(q.dateArrivee),
          date_depart: q.journeeEtude ? iso(q.dateArrivee) : iso(q.dateDepart),
          nombre_de_personnes: nb,
          message: txt(c.message, 4000),
          budget_estime: seg !== "seminaire" && p.estimation?.ttc ? `${Math.round(p.estimation.ttc)} € TTC (estimation questionnaire)`
            : p.estimation?.ht ? `${Math.round(p.estimation.ht)} € HT (estimation questionnaire)` : null,
          suivi_source: q.agence ? "questionnaire (agence)" : "questionnaire",
          details_json: JSON.stringify(details),
          estimation_ht: p.estimation?.ht ? Math.round(p.estimation.ht) : null,
        };
        await sbFetch(env, `/rpc/public_demande`, { method: "POST", body: JSON.stringify({ p: row }) });
        // Demande commencée ou estimation faite avec le même e-mail : remplacées par cette demande complète
        if (!interne) await sbFetch(env, `/rpc/public_lead_convertir`, { method: "POST", body: JSON.stringify({ p_email: row.email }) })
          .catch(e => console.error("Leads convertis :", e.message));
        // Alerte à Waël + accusé de réception au client via Google Apps Script (NOTIF_URL = URL du déploiement web, secret Worker ; code : apps-script/n3/Code.js).
        // Envoyée après l'enregistrement, sans bloquer la réponse ; un échec n'annule jamais la demande.
        // Saisie interne : Waël est déjà en contact, ni alerte ni accusé de réception.
        if (env.NOTIF_URL && env.READ_ONLY !== "true" && !interne) {
          const alerte = fetch(env.NOTIF_URL, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: row.id, espace: `https://admin.domainesesquier.com/mon-sejour?c=${cle}`,
              segment: seg, type: row.type, nom_client: row.nom_client,
              contact: `${txt(c.prenom)} ${txt(c.nom)}`.trim(), prenom: row.prenom_contact, organisation: row.entreprise,
              email: row.email, telephone: row.telephone, journee_etude: !!q.journeeEtude,
              date_arrivee: row.date_arrivee, date_depart: row.date_depart, personnes: nb,
              estimation_ht: row.estimation_ht, message: row.message, source: row.suivi_source, origine: txt(p.origine, 300),
            }),
          }).catch(e => console.error("Alerte mail :", e.message));
          if (ctx && ctx.waitUntil) ctx.waitUntil(alerte); else await alerte;
        }
        return json(interne ? { ok: true } : { ok: true, cle }, 201, env, requestOrigin);
      }

      // ── ESPACE CLIENT « Mon séjour » (mon-sejour.html) ──
      // Lien privé par dossier ; lecture, signature et infos passent par des fonctions SQL
      // security definer (migrations/2026-11_espace_client.sql) qui ne renvoient que les champs utiles.
      if (url.pathname.startsWith("/api/public/sejour")) {
        const cleOk = c => /^[A-Za-z0-9]{24}$/.test(c || "");
        const introuvable = () => json({ error: { message: "Lien invalide ou expiré" } }, 404, env, requestOrigin);
        const lire = c => sbFetch(env, `/rpc/public_sejour`, { method: "POST", body: JSON.stringify({ p_cle: c }) });

        if (url.pathname === "/api/public/sejour" && method === "GET") {
          const c = url.searchParams.get("c");
          if (!cleOk(c)) return introuvable();
          const sejour = await lire(c);
          return sejour ? json({ sejour }, 200, env, requestOrigin) : introuvable();
        }

        if (method === "POST") {
          const raw = await request.text();
          if (raw.length > 120000) return json({ error: { message: "Envoi trop volumineux" } }, 413, env, requestOrigin);
          let p;
          try { p = JSON.parse(raw); } catch { return json({ error: { message: "JSON invalide" } }, 400, env, requestOrigin); }
          if (!cleOk(p?.c)) return introuvable();
          const txt = (v, n = 200) => String(v ?? "").trim().slice(0, n);

          if (url.pathname === "/api/public/sejour/signer") {
            const nom = txt(p.nom, 120), version = txt(p.version, 40);
            const image = typeof p.image === "string" && p.image.length <= 90000
              && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(p.image) ? p.image : "";
            if (p.accepte !== true || nom.length < 3 || !image) {
              return json({ error: { message: "Signature incomplète : case, nom et signature sont nécessaires." } }, 400, env, requestOrigin);
            }
            // Empreinte SHA-256 du document signé : le séjour tel qu'affiché (sans l'espace client) + version des conditions
            const sejour = await lire(p.c);
            if (!sejour) return introuvable();
            const { espace, ...doc } = sejour;
            const octets = new TextEncoder().encode(JSON.stringify({ doc, version }));
            const empreinte = [...new Uint8Array(await crypto.subtle.digest("SHA-256", octets))]
              .map(b => b.toString(16).padStart(2, "0")).join("");
            const out = await sbFetch(env, `/rpc/public_sejour_signer`, {
              method: "POST",
              body: JSON.stringify({ p_cle: p.c, p: {
                nom, image, version, empreinte,
                ip: request.headers.get("CF-Connecting-IP") || "", ua: txt(request.headers.get("User-Agent"), 300),
              } }),
            });
            if (!out?.ok) {
              const m = { deja_signe: "Ce document est déjà signé.", annule: "Cette réservation est annulée.",
                devis_non_pret: "Votre devis n'est pas encore prêt à être signé. Nous vous écrivons dès qu'il est disponible." }[out?.erreur] || "Signature impossible, réessayez.";
              return json({ error: { message: m } }, 409, env, requestOrigin);
            }
            // Alerte « document signé » (script Google NOTIF_URL) : contact@, plus copie au père pour les dossiers OZZA
            if (env.NOTIF_URL && env.READ_ONLY !== "true") {
              const t = String(sejour.type || "").toLowerCase();
              const emetteur = sejour.dossier?.companyProfile
                || ((!t || t.includes("séminaire") || t.includes("pro")) ? "foudre" : "ozza");
              const f = sejour.dossier?.financials || {};
              const alerte = fetch(env.NOTIF_URL, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  evenement: "signature", id: out.id, emetteur, signataire: nom,
                  nom_client: sejour.nom_client, type: sejour.type,
                  date_arrivee: sejour.arrivee, date_depart: sejour.depart, personnes: sejour.personnes,
                  total_ttc: f.totalTTC || null, acompte: sejour.acompte_montant || f.acompte30 || null,
                }),
              }).catch(e => console.error("Alerte signature :", e.message));
              if (ctx && ctx.waitUntil) ctx.waitUntil(alerte); else await alerte;
            }
            return json({ ok: true, empreinte }, 200, env, requestOrigin);
          }

          if (url.pathname === "/api/public/sejour/infos") {
            // Répartition { gîte: "prénoms" } et infos pratiques : textes courts uniquement
            const repartition = {};
            Object.entries(p.repartition && typeof p.repartition === "object" ? p.repartition : {}).slice(0, 20)
              .forEach(([k, v]) => { const g = txt(k, 40); if (g) repartition[g] = txt(v, 600); });
            const i = p.infos && typeof p.infos === "object" ? p.infos : {};
            const n = (v, max) => v === null || v === "" || v === undefined ? null : Math.max(0, Math.min(max, parseInt(v, 10) || 0));
            const infos = {
              heure_arrivee: /^\d{2}:\d{2}$/.test(i.heure_arrivee || "") ? i.heure_arrivee : "",
              telephone_jour_j: txt(i.telephone_jour_j, 40),
              adultes: n(i.adultes, 500), enfants: n(i.enfants, 200), bebes: n(i.bebes, 50),
              regime: txt(i.regime, 600), message: txt(i.message, 2000),
            };
            const out = await sbFetch(env, `/rpc/public_sejour_infos`, {
              method: "POST", body: JSON.stringify({ p_cle: p.c, p: { repartition, infos } }),
            });
            return out?.ok ? json({ ok: true }, 200, env, requestOrigin) : introuvable();
          }
        }
        return json({ error: { message: "Route inconnue" } }, 404, env, requestOrigin);
      }

      // Leads du site, avant la demande de devis : demande commencée (questionnaire), brochure, estimation, rappel.
      // Dossier « à traiter » sans entrée de calendrier (rpc public_lead, migrations/2026-10_public_lead.sql).
      // Alerte à Waël + mail au client par le script Google seulement si NOTIF_LEADS = "true" (script mis à jour) ;
      // jamais pour une demande commencée (elle devient souvent une demande complète quelques minutes après).
      if (url.pathname === "/api/public/lead" && method === "POST") {
        // JSON (pages du site) ; le Crochet web d'Elementor 4.3 envoie un formulaire encodé (ou multipart)
        const ct = (request.headers.get("Content-Type") || "").toLowerCase();
        let p = null;
        if (ct.includes("multipart/form-data")) {
          const fd = await request.formData().catch(() => null);
          if (fd) p = Object.fromEntries([...fd.entries()].filter(([, v]) => typeof v === "string"));
        } else {
          const raw = await request.text();
          if (raw.length > 12000) return json({ error: { message: "Demande trop volumineuse" } }, 413, env, requestOrigin);
          try { p = JSON.parse(raw); } catch { if (raw.includes("=")) p = Object.fromEntries(new URLSearchParams(raw)); }
        }
        if (!p || typeof p !== "object") return json({ error: { message: "JSON invalide", recu: ct } }, 400, env, requestOrigin);
        // Formulaires « Brochure … » du site (Elementor, action Crochet web, URL ?source=elementor&kind=brochure&segment=mariage) :
        // champs dans l'ordre prénom, e-mail, téléphone (formData{} en JSON, formData[…] ou champs à plat en formulaire encodé).
        // Pas d'alerte du script Google (Elementor écrit déjà à contact@) ni de mail automatique au client :
        // Waël l'envoie depuis l'onglet Suivi du dossier (panneau « Mail brochure »).
        const qp = url.searchParams;
        if (!p.kind && (qp.get("source") === "elementor" || (p.formData && typeof p.formData === "object"))) {
          const nomForm = String(p.formName || p.form_name || "");
          const META = /^(postId|formId|formName|timestamp|siteUrl|post_id|form_id|form_name|action|_nonce|referer_title|referrer)$/;
          const brut = p.formData && typeof p.formData === "object" ? Object.values(p.formData) : Object.entries(p).filter(([k]) => !META.test(k)).map(([, v]) => v);
          const vals = brut.map(v => String((v && typeof v === "object" ? (Array.isArray(v) ? v.join(" ") : v.value) : v) ?? "").trim());
          const email = vals.find(v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) || "";
          const telephone = vals.find(v => v !== email && /^\+?[\d\s.()-]{9,}$/.test(v)) || "";
          const kind = qp.get("kind") || (/brochure/i.test(nomForm) ? "brochure" : null);
          const segment = qp.get("segment") || (/mariage/i.test(nomForm) ? "mariage" : /groupe/i.test(nomForm) ? "groupe" : "seminaire");
          p = {
            kind, segment, prenom: vals.find(v => v && v !== email && v !== telephone) || "", email, telephone,
            origine: `Formulaire du site : ${nomForm || segment}`, source: "elementor", _cles: Object.keys(p).slice(0, 12),
          };
        }
        const txt = (v, n = 200) => String(v ?? "").trim().slice(0, n);
        const iso = v => /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : null;
        const kind = ["partiel", "brochure", "estimation", "rappel"].includes(p?.kind) ? p.kind : null;
        if (!kind) return json({ error: { message: "Type de demande inconnu" } }, 400, env, requestOrigin);
        if (p.hp || (typeof p.duree === "number" && p.duree < 2500)) return json({ ok: true }, 201, env, requestOrigin);
        const email = txt(p.email), tel = txt(p.telephone, 40);
        const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
        if (kind === "rappel" ? tel.replace(/\D/g, "").length < 9 : !emailOk) {
          return json({ error: { message: "Champs requis manquants", cles: p._cles } }, 400, env, requestOrigin);
        }
        const q = p.reponses && typeof p.reponses === "object" ? p.reponses : {};
        const nb = Math.max(0, Math.min(500, parseInt(q.participants ?? p.participants, 10) || 0));
        const seg = ["groupe", "mariage"].includes(p.segment) ? p.segment : "seminaire";
        const est = p.estimation && typeof p.estimation === "object" ? p.estimation : null;
        const creneau = txt(p.creneau, 60), resume = txt(p.resume, 120);
        const message = [
          { partiel: "Demande commencée sur le questionnaire, pas encore envoyée.", brochure: `Brochure ${{ seminaire: "séminaire", groupe: "groupe", mariage: "mariage" }[seg]} demandée sur le site.`,
            estimation: "Estimation de budget faite sur le site.", rappel: "Demande de rappel téléphonique." }[kind],
          est?.min_pp && est?.max_pp ? `Estimation affichée : ${Math.round(est.min_pp)} à ${Math.round(est.max_pp)} € HT / pers.${resume ? ` (${resume})` : ""}` : "",
          creneau ? `Créneau souhaité : ${creneau}` : "",
        ].filter(Boolean).join("\n");
        const id = kind === "partiel" && /^rec[A-Za-z0-9]{14}$/.test(p.id || "") ? p.id : newRecId();
        const row = {
          id,
          nom_client: txt(p.organisation) || `${txt(p.prenom)} ${txt(p.nom)}`.trim() || email || tel,
          entreprise: txt(p.organisation) || null,
          prenom_contact: txt(p.prenom, 100), nom_contact: txt(p.nom, 100),
          email, telephone: tel, segment: seg,
          type: { seminaire: "Séminaire", groupe: "séjour de groupe", mariage: "mariage" }[seg],
          date_arrivee: iso(q.dateArrivee), date_depart: q.journeeEtude ? iso(q.dateArrivee) : iso(q.dateDepart),
          nombre_de_personnes: nb, message,
          budget_estime: est?.ht ? `${Math.round(est.ht)} € HT (estimation ${kind === "partiel" ? "questionnaire" : "site"})` : null,
          suivi_source: `lead · ${kind}`,
          details_json: JSON.stringify({ type: seg === "seminaire" ? "pro" : "prive", source: "lead", lead: { kind, reponses: q, estimation: est, creneau, origine: txt(p.origine, 300) } }),
          estimation_ht: est?.ht ? Math.round(est.ht) : null,
        };
        await sbFetch(env, `/rpc/public_lead`, { method: "POST", body: JSON.stringify({ p: row }) });
        if (kind !== "partiel" && p.source !== "elementor" && env.NOTIF_URL && env.NOTIF_LEADS === "true" && env.READ_ONLY !== "true") {
          const alerte = fetch(env.NOTIF_URL, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              lead: kind, id, segment: seg, nom_client: row.nom_client, prenom: row.prenom_contact, organisation: row.entreprise,
              email, telephone: tel, personnes: nb, creneau, resume, estimation: est, origine: txt(p.origine, 300),
            }),
          }).catch(e => console.error("Alerte lead :", e.message));
          if (ctx && ctx.waitUntil) ctx.waitUntil(alerte); else await alerte;
        }
        return json({ ok: true, id }, 201, env, requestOrigin);
      }

      // ── LIBRARY ────────────────────────────────────────────
      if (url.pathname === "/api/library" && method === "GET") {
        const typeFilter = url.searchParams.get("type");
        const filter = typeFilter ? `type=eq.${typeFilter}&` : '';
        const rows = await sbFetch(env, `/bibliotheque_prestations?${filter}order=id.asc`);
        return json({ records: rows.map(libraryRowToRecord) }, 200, env, requestOrigin);
      }

      if (url.pathname === "/api/library" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (!body.fields) return json({ error: { message: "{ fields } requis" } }, 400, env, requestOrigin);
        const f = body.fields;
        const row = {
          nom:         f.Nom         || f.nom         || "",
          description: f.Description || f.description || "",
          categorie:   f.Catégorie   || f.categorie   || "",
          prix_ht:     f['Prix HT']  || f.prix_ht     || 0,
          tva:         f.TVA         || f.tva         || "10%",
          actif:       f.Actif !== undefined ? f.Actif : true,
          type:        f.Type        || f.type        || "devis",
          heure:       f.Heure       || f.heure       || null,
          tag:         f.Tag         || f.tag         || null,
        };
        const result = await sbFetch(env, `/bibliotheque_prestations`, { method: "POST", body: JSON.stringify(row) });
        const saved = Array.isArray(result) ? result[0] : result;
        if (!saved) return json({ error: { message: "Échec création bibliothèque" } }, 500, env, requestOrigin);
        return json(libraryRowToRecord(saved), 201, env, requestOrigin);
      }

      if (url.pathname === "/api/library" && method === "PATCH") {
        const body = await request.json().catch(() => ({}));
        if (!body.id || !body.fields) return json({ error: { message: "{ id, fields } requis" } }, 400, env, requestOrigin);
        const numId = String(body.id).replace(/^lib_/, '');
        const f = body.fields;
        const row = {};
        if (f.Nom         !== undefined) row.nom         = f.Nom;
        if (f.Description !== undefined) row.description = f.Description;
        if (f.Catégorie   !== undefined) row.categorie   = f.Catégorie;
        if (f['Prix HT']  !== undefined) row.prix_ht     = f['Prix HT'];
        if (f.TVA         !== undefined) row.tva         = f.TVA;
        if (f.Actif       !== undefined) row.actif       = f.Actif;
        if (f.Type        !== undefined) row.type        = f.Type;
        if (f.Heure       !== undefined) row.heure       = f.Heure;
        if (f.Tag         !== undefined) row.tag         = f.Tag;
        const result = await sbFetch(env, `/bibliotheque_prestations?id=eq.${numId}`, {
          method: "PATCH", body: JSON.stringify(row),
        });
        const saved = Array.isArray(result) ? result[0] : result;
        if (!saved) return json({ error: { message: `Item '${body.id}' introuvable` } }, 404, env, requestOrigin);
        return json(libraryRowToRecord(saved), 200, env, requestOrigin);
      }

      if (url.pathname === "/api/library" && method === "DELETE") {
        const body = await request.json().catch(() => ({}));
        const rawId = body.id || url.searchParams.get("id");
        if (!rawId) return json({ error: { message: "ID requis" } }, 400, env, requestOrigin);
        const numId = String(rawId).replace(/^lib_/, '');
        await sbFetch(env, `/bibliotheque_prestations?id=eq.${numId}`, { method: "DELETE" });
        return json({ success: true, id: rawId }, 200, env, requestOrigin);
      }

      // ── NUMÉROTATION SÉQUENTIELLE ──────────────────────────
      // Incrémente atomiquement un compteur par série et renvoie le prochain
      // numéro. Garantit une suite continue sans trou ni doublon.
      if (url.pathname === "/api/next-number" && method === "POST") {
        const body = await request.json().catch(() => ({}));
        const series = (body.series || "").toString().trim();
        if (!series) return json({ error: { message: "series requis" } }, 400, env, requestOrigin);
        // RPC Postgres atomique (UPSERT + increment)
        const result = await sbFetch(env, `/rpc/next_doc_number`, {
          method: "POST",
          body: JSON.stringify({ p_series: series }),
        });
        const number = Array.isArray(result) ? result[0] : result;
        return json({ series, number }, 200, env, requestOrigin);
      }

      return json({ error: { message: "Not found" } }, 404, env, requestOrigin);

    } catch (err) {
      return json({ error: { message: String(err.message || err) } }, 500, env, requestOrigin);
    }
  },
};
