// Lancer : node tests/pricing-engine.test.js
const assert = require('node:assert');
const grille = require('../assets/grille_2027.json');
const { compute } = require('../assets/pricing-engine.js');

const lieu = r => r.lignes.filter(l => ['hebergement', 'lieu'].includes(l.cat)).reduce((s, l) => s + l.total, 0);
const sem = (personnes, nuits, extra = {}) => compute(grille, { segment: 'seminaire', dateArrivee: '2027-09-07', personnes, nuits, ...extra });

const cas = [
    // Séminaire : partie lieu (hébergement + forfait lieu) des devis 2026
    ['CAP 5, 11 p, 1 nuit', lieu(sem(11, 1)), 2355],
    ['JRI, 13 p, 2 nuits', lieu(sem(13, 2)), 4930],
    ['Tohero, 29 p, 1 nuit', lieu(sem(29, 1)), 3765],
    ['Etail, 28 p, 2 nuits', lieu(sem(28, 2)), 7360],
    ['Sandfall, 30 p, 1 nuit', lieu(sem(30, 1)), 3850],
    ['greenmyvoyage, 30 p, 4 nuits', lieu(sem(30, 4)), 15400],
    ['Tohero tarif agence', lieu(sem(29, 1, { agence: true })), 3388.5],
    ['Séminaire 8 p facturé 10', lieu(sem(8, 1)), 2300],
    // Groupe : exemples publiés sur la grille groupe
    ['Groupe 35 p, 2 nuits, draps', compute(grille, { segment: 'groupe', dateArrivee: '2027-06-11', personnes: 35, nuits: 2, options: { draps: 35 } }).totaux.ttc, 4350],
    ['Groupe pont 3 nuits, draps', compute(grille, { segment: 'groupe', dateArrivee: '2027-05-06', personnes: 35, nuits: 3, options: { draps: 35 } }).totaux.ttc, 6100],
    ['Groupe basse saison janvier', compute(grille, { segment: 'groupe', dateArrivee: '2027-01-15', personnes: 30, nuits: 2 }).totaux.ttc, 3500],
    ['Groupe fêtes (pas de remise)', compute(grille, { segment: 'groupe', dateArrivee: '2026-12-30', personnes: 30, nuits: 2 }).totaux.ttc, 4000],
    // Mariage : forfait
    ['Mariage 40 convives Champs d\'olivier', compute(grille, { segment: 'mariage', dateArrivee: '2027-06-19', mariage: { vinHonneur: 40, diner: 40 } }).totaux.ttc, 7950],
    ['Mariage 80 au dîner, 100 au vin d\'honneur', compute(grille, { segment: 'mariage', dateArrivee: '2027-06-19', mariage: { vinHonneur: 100, diner: 80 } }).totaux.ttc, 10400],
    ['Mariage 3 nuits', compute(grille, { segment: 'mariage', dateArrivee: '2027-06-18', mariage: { diner: 40, nuitsSup: 1 } }).totaux.ttc, 9700],
    ['Mariage 80 basse saison', compute(grille, { segment: 'mariage', dateArrivee: '2027-02-13', mariage: { vinHonneur: 80, diner: 80 } }).totaux.ttc, 8500],
    ['Mariage 2 soirées Archipel, 80', compute(grille, { segment: 'mariage', dateArrivee: '2027-06-19', mariage: { vinHonneur: 80, diner: 80, secondeSoiree: true } }).totaux.ttc, 11250],
];

let ko = 0;
cas.forEach(([nom, obtenu, attendu]) => {
    const ok = Math.abs(obtenu - attendu) < 0.01;
    if (!ok) ko++;
    console.log(`${ok ? 'OK ' : 'KO '} ${nom} : ${obtenu} (attendu ${attendu})`);
});

// Contrôles de structure
const m = compute(grille, { segment: 'mariage', dateArrivee: '2027-06-19', mariage: { vinHonneur: 80, diner: 80 } });
assert.strictEqual(m.entite, 'ozza');
assert.strictEqual(sem(20, 1).entite, 'foudre');
const part10 = m.lignes.filter(l => l.tva === 10).reduce((s, l) => s + l.ttc, 0);
assert.strictEqual(part10, 4400, 'TVA 10 % mariage = hébergement + linge');
const angly = compute(grille, { segment: 'mariage', dateArrivee: '2027-12-04', mariage: { vinHonneur: 80, diner: 80, secondeSoiree: true } });
assert.strictEqual(angly.totaux.ttc, 9562.5, 'Mariage 80 basse saison + 2e soirée');
assert.strictEqual(angly.lignes.length, 6, 'Mariage : nuits, ménage, draps, réception, 2e soirée, invités');
assert.deepStrictEqual(m.lignes.slice(0, 3).map(l => [l.qte, l.pu, l.ttc]), [[2, 1750, 3500], [1, 500, 500], [40, 10, 400]], 'Mariage : prix de la nuit, du ménage et des draps');
const chg = nuits => (compute(grille, { segment: 'groupe', dateArrivee: '2029-07-16', personnes: 22, nuits, options: { draps: 22 } }).lignes.find(l => /^Changement/.test(l.label)) || {}).ttc || 0;
assert.deepStrictEqual([2, 7, 8, 13, 14, 15].map(chg), [0, 0, 220, 220, 220, 440], 'Changement de draps : 1 fois par semaine');
assert.ok(!angly.lignes.some(l => /basse saison/.test(l.label)), 'Remise annoncée une seule fois');
assert.strictEqual(angly.remise.economie, 1687.5, 'Économie basse saison');
assert.ok(/samedi.*lundi/.test(angly.lignes.find(l => /^Forfait réception/.test(l.label)).detail), 'Jours réels dans le forfait réception');
assert.ok(sem(45, 1).manuel.length > 0, 'Plus de 40 personnes → manuel');
assert.ok(!sem(25, 1, { prestations: [{ code: 'kayak', qte: 1 }] }).lignes.some(l => l.cat === 'service'), 'Activité → conception incluse dans la salle, pas de ligne');

// Questionnaire séminaire : 25 p, 2 jours / 1 nuit, arrivée matin, départ en fin de journée, pension, pauses
const { fromQuestionnaire } = require('../assets/pricing-engine.js');
const fq = fromQuestionnaire(grille, { participants: 25, dateArrivee: '2027-09-07', dateDepart: '2027-09-08', arrivee: 'matin', depart: 'soir', restauration: 'pension', pauses: true, activites: ['kayak'] });
const rq = compute(grille, fq.demande);
const qte = code => (fq.demande.prestations.find(x => x.code === code) || {}).qte || 0;
assert.deepStrictEqual([qte('accueil_cafe'), qte('petit_dej'), qte('collation'), qte('dejeuner'), qte('diner')], [25, 25, 75, 50, 25]);
// 2375 (1000 + 55 × 25) + salle 2 × 1050 (journées complètes : arrivée matin, départ soir) + repas 25 × 165 + kayak 1000 + conception 250
const okQ = Math.abs(rq.totaux.ht - 9600) < 0.01;
if (!okQ) ko++;
console.log(`${okQ ? 'OK ' : 'KO '} Questionnaire 25 p 2j/1n pension + kayak : ${rq.totaux.ht} (attendu 9600)`);
const etude = fromQuestionnaire(grille, { participants: 15, dateArrivee: '2027-03-10', journeeEtude: true, arrivee: 'matin', restauration: 'pension', pauses: true });
assert.strictEqual(etude.demande.nuits, 0);
assert.ok(!compute(grille, etude.demande).lignes.some(l => l.cat === 'hebergement'), 'Journée d\'étude sans hébergement');

console.log(ko ? `\n${ko} cas en échec` : '\nTous les cas passent');
process.exit(ko ? 1 : 0);


// Salle + privatisation + coordinateur : 750 € jusqu'à 15 p puis +30 €/pers, plein tarif chaque jour (remises à la main)
const sal = sem(20, 2).lignes.filter(l => l.cat === 'lieu').reduce((t, l) => t + l.total, 0);
assert.strictEqual(sal, 1800, 'Salle 20 p 3j/2n = 2 jours de travail à plein tarif, coordinateur absorbé');
const s21 = (jc) => sem(20, 1, { journeesCompletes: jc }).lignes.filter(l => l.cat === 'lieu').reduce((t, l) => t + l.total, 0);
assert.strictEqual(s21(false), 900, '2j/1n = 1 jour de salle');
assert.strictEqual(s21(true), 1800, '2j/1n en journées complètes = 2 jours de salle');
