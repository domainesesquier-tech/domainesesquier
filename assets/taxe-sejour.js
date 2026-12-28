/* Taxe de séjour : calcul unique pour le devis, le mail, la facture et la page client.
 * Barème Archipel de Thau à compter du 01/01/2027, hébergement NON CLASSÉ :
 * 5 % du prix HT de la nuit par personne hébergée, + 44 % de parts additionnelles, plafond 6,91 €.
 * Due par adulte (18 ans et plus) et par nuit, en sus du total TTC, hors TVA, réglée avec le solde.
 * Si les gîtes sont classés : remplacer « tarifFixe: null » par le tarif de la catégorie (1★ : 1.15, 2★ : 1.44, 3★ : 1.73).
 */
(function (racine) {
  const BAREME = { depuis: '2027-01-01', taux: 0.05, additionnelles: 0.44, plafond: 6.91, maxHeberges: 40, tarifFixe: null };
  const HEBERGEMENT = /h[ée]bergement|g[iî]tes?\b|\bnuit[ée]es?\b|\bchambres?\b|couchages?|^(le |forfait )?domaine\b|privatisation du domaine|nuit suppl|lit d.appoint/i;
  const SERVICE = /^(forfait )?(m[ée]nage|draps|linge|serviettes|taxe|caution)/i; // facturés à part : hors base
  // Forfait mariage de la grille : 4 400 € = nuits 3 500 € + ménage 500 € + linge 400 € ; ancienne ligne à 4 000 € = nuits + ménage.
  const partNuits = (label, segment) => segment !== 'mariage' ? 1
    : /^le domaine, \d+ nuits/i.test(label) ? 3500 / 4400 : /^domaine \d+ nuits.*m[ée]nage/i.test(label) ? 3500 / 4000 : 1;
  const cent = v => Math.round((v + Number.EPSILON) * 100) / 100;
  const texte = h => String(h || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const jour = v => Date.parse(String(v || '').slice(0, 10) + 'T12:00:00Z');

  // lignes : [{ label, ht (total HT), option }] ; adultes : nombre saisi à la main, sinon tous les hébergés
  function calculer({ segment, personnes, arrivee, depart, lignes, adultes }) {
    const nuits = Math.round((jour(depart) - jour(arrivee)) / 86400000);
    if (!(nuits > 0)) return { taxe: null, raison: 'sans-nuit' };
    if (String(arrivee).slice(0, 10) < BAREME.depuis) return { taxe: null, raison: 'avant-2027' };
    const heberges = Math.min(Number(personnes) || 0, BAREME.maxHeberges);
    if (!(heberges > 0)) return { taxe: null, raison: 'sans-effectif' };
    const base = (lignes || []).reduce((t, l) => {
      const label = texte(l.label);
      return l.option || SERVICE.test(label) || !HEBERGEMENT.test(label) ? t : t + (Number(l.ht) || 0) * partNuits(label, segment);
    }, 0);
    if (!(base > 0) && !BAREME.tarifFixe) return { taxe: null, raison: 'sans-hebergement' };
    const tarif = BAREME.tarifFixe || Math.min(BAREME.plafond, cent(base / nuits / heberges * BAREME.taux * (1 + BAREME.additionnelles)));
    const manuel = adultes !== undefined && adultes !== null;
    const n = manuel ? Math.max(0, Math.min(heberges, parseInt(adultes, 10) || 0)) : heberges;
    return { taxe: { tarif, adultes: n, nuits, total: cent(tarif * n * nuits), manuel }, raison: '' };
  }

  // Depuis un dossier enregistré. Document signé : le montant accepté par le client ne bouge plus.
  function duDossier({ dossier, segment, personnes, arrivee, depart, signe }) {
    const f = dossier?.financials || {}, sauve = f.taxeSejour || null;
    if (signe && sauve) return sauve;
    const lignes = (Array.isArray(f.lines) ? f.lines : []).filter(l => l.type === 'pricing' && l.section !== 'options')
      .map(l => ({ label: l.label, option: !!l.option, ht: (Number(l.qty) || 0) * (Number(l.unitPriceHT) || 0) }));
    const r = calculer({ segment, personnes, arrivee, depart, lignes, adultes: sauve?.manuel ? sauve.adultes : undefined });
    return r.taxe || (r.raison === 'sans-nuit' ? null : sauve);
  }
  const api = { BAREME, calculer, duDossier };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  racine.TaxeSejour = api;
})(typeof window !== 'undefined' ? window : globalThis);
