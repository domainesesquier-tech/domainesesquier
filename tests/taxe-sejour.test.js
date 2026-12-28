const T = require('../assets/taxe-sejour.js'), P = require('../assets/pricing-engine.js'), G = require('../assets/grille_2027.json');
let ko = 0; const eg = (n, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); if (!ok) ko++; console.log(ok ? 'OK ' : 'KO ', n, ':', a, ok ? '' : `(attendu ${b})`); };
const L = (label, ht, option) => ({ label, ht, option });
const c = (segment, personnes, arrivee, depart, lignes, adultes) => T.calculer({ segment, personnes, arrivee, depart, lignes, adultes });
const O = '2027-10-08', D = '2027-10-10';
eg('mariage 4 400 €', c('mariage', 40, O, D, [L('Le domaine, 2 nuits', 4000), L("Forfait réception, salle Champs d'olivier", 2958)]).taxe.total, 228.8);
eg('groupe, ménage et draps à part', c('groupe', 40, O, D, [L("Le domaine pour votre groupe (8 gîtes, Champs d'olivier, piscine, jardins)", 3181.82), L('Ménage de fin de séjour', 454.55), L('Draps', 363.64)]).taxe.total, 228.8);
eg('8 mineurs', c('groupe', 40, O, D, [L('Le domaine', 3181.82)], 32).taxe.total, 183.04);
eg('plafond', c('groupe', 10, O, D, [L('Le domaine', 3181.82)]).taxe.tarif, 6.91);
eg('option ignorée', c('groupe', 40, O, D, [L('Le domaine', 3181.82), L('Nuit supplémentaire', 1590, true)]).taxe.total, 228.8);
eg("journée d'étude", c('seminaire', 20, O, O, [L('Salle', 1000)]).raison, 'sans-nuit');
eg('séjour 2026', c('seminaire', 20, '2026-12-29', '2026-12-31', [L('Hébergement', 1000)]).raison, 'avant-2027');
eg('aucune ligne reconnue', c('seminaire', 20, O, D, [L('Salle', 1000)]).raison, 'sans-hebergement');
// Tous les devis produits par la grille, dans les trois segments, ont une taxe dès qu'il y a une nuit
for (const [segment, extra] of [['seminaire', {}], ['groupe', { options: { draps: 30 } }], ['mariage', { mariage: { diner: 40 } }]]) for (const personnes of [12, 25, 40]) for (const nuits of [1, 2, 3]) for (const dateArrivee of ['2027-02-05', '2027-10-08']) {
  const d = { segment, personnes, nuits, jours: nuits + 1, dateArrivee, ...extra }; let r;
  try { r = P.compute(G, d); } catch (e) { ko++; console.log('KO moteur', segment, e.message); continue; }
  const dep = new Date(Date.parse(dateArrivee + 'T12:00:00Z') + nuits * 864e5).toISOString().slice(0, 10);
  const t = c(segment, personnes, dateArrivee, dep, r.lignes.map(l => L(l.label, l.ht)));
  if (!(t.taxe?.total > 0)) { ko++; console.log('KO', segment, personnes, nuits, t.raison); }
}
eg('signé : montant figé', T.duDossier({ dossier: { financials: { taxeSejour: { total: 288 }, lines: [] } }, signe: true }).total, 288);
console.log(ko ? `${ko} échec(s)` : 'Taxe de séjour : tous les cas passent'); process.exit(ko ? 1 : 0);
