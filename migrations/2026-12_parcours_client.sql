-- Parcours client (28/12/2026) : un seul lien, de la demande à l'arrivée.
--   1. public_demande enregistre la clé d'espace créée par le Worker. Le planning ne change pas :
--      une demande bloque toujours l'ensemble du domaine.
--   2. public_sejour ne renvoie ni prix ni logements tant que le devis n'est pas envoyé,
--      et masque ce qui n'est pas proposé aux clients (le domaine compte 8 gîtes).
--   3. public_sejour_signer refuse la signature sans devis envoyé ou avec un total à 0 €.
-- À exécuter AVANT le Worker et la page. Retour arrière : relancer les fonctions de
-- 2026-10_public_demande.sql et 2026-11_espace_client.sql. Aucune donnée n'est modifiée.

begin;

-- Devis consultable et signable : dossier sorti de « à traiter » et total supérieur à 0 €.
-- « devis signé » reste accepté : c'est aussi le statut d'un dossier validé à la main, pas encore signé en ligne.
create or replace function public.sejour_devis_pret(p_statut text, p_dossier text)
returns boolean
language sql
immutable
set search_path = public
as $$
  select lower(trim(coalesce(p_statut, ''))) in ('devis envoyé', 'devis signé', 'confirmé', 'acompte reçu', 'effectué')
     and case when ((nullif(p_dossier, '')::jsonb) #>> '{financials,totalTTC}') ~ '^[0-9]+([.][0-9]+)?$'
              then ((nullif(p_dossier, '')::jsonb) #>> '{financials,totalTTC}')::numeric > 0
              else false end
$$;
revoke all on function public.sejour_devis_pret(text, text) from public;

create or replace function public.public_demande(p jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pid planning.id%type;
begin
  -- 1) Calendrier : la date passe en « Demandé » (affichée « sur demande » sur le calendrier public)
  -- logements obligatoire : une demande bloque l'ensemble du domaine (liste habituelle des réservations de groupe)
  insert into planning (nom, type, date_arrivee, date_depart, statut, nb_personnes, montant, notes, contact_tel, logements)
  values (
    left(p->>'nom_client', 200),
    case p->>'segment' when 'groupe' then 'Week-end privé' when 'mariage' then 'Mariage' else 'Séminaire' end,
    (p->>'date_arrivee')::date, (p->>'date_depart')::date, 'Demandé',
    least(greatest(coalesce((p->>'nombre_de_personnes')::int, 0), 0), 500),
    nullif(p->>'estimation_ht', '')::numeric,
    'Demande reçue via le questionnaire du site', left(p->>'telephone', 40),
    array['Acacia','Hibiscus','Pivoine','Belle de nuit','Iris','Rose','Figuier','Jasmin','Clos Josette','Sous les toits','Champs d''Olivier','Archipel']
  )
  returning id into v_pid;

  -- 2) Dossier client, relié à l'entrée du calendrier
  insert into reservations (
    id, nom_client, entreprise, prenom_contact, nom_contact, email, telephone,
    type, statut, date_arrivee, date_depart, nombre_de_personnes,
    message, budget_estime, suivi_source, details_json, planning_id, espace_cle
  ) values (
    p->>'id',
    left(p->>'nom_client', 200), left(p->>'entreprise', 200),
    left(p->>'prenom_contact', 100), left(p->>'nom_contact', 100),
    left(p->>'email', 200), left(p->>'telephone', 40),
    case p->>'segment' when 'groupe' then 'séjour de groupe' when 'mariage' then 'mariage' else 'Séminaire' end, 'à traiter',
    (p->>'date_arrivee')::date, (p->>'date_depart')::date,
    least(greatest(coalesce((p->>'nombre_de_personnes')::int, 0), 0), 500),
    left(p->>'message', 4000), left(p->>'budget_estime', 100),
    left(p->>'suivi_source', 60), left(p->>'details_json', 15000), v_pid::text,
    case when p->>'espace_cle' ~ '^[A-Za-z0-9]{24}$' then p->>'espace_cle' end
  );
end;
$$;

create or replace function public.public_sejour(p_cle text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'nom_client',      r.nom_client,
    'entreprise',      r.entreprise,
    'prenom',          r.prenom_contact,
    'nom',             r.nom_contact,
    'type',            r.type,
    'statut',          r.statut,
    'arrivee',         r.date_arrivee,
    'depart',          r.date_depart,
    'personnes',       r.nombre_de_personnes,
    'devis_pret',      v.visible,
    'acompte_paye',    coalesce(r.acompte_paye, false),
    'acompte_montant', case when v.visible then r.acompte_montant end,
    'dossier',         case when not v.visible or r.dossier_json is null then null else jsonb_build_object(
                         'companyProfile', (r.dossier_json::jsonb) -> 'companyProfile',
                         'prixTTC',        (r.dossier_json::jsonb) -> 'prixTTC',
                         'motAccueil',     (r.dossier_json::jsonb) -> 'motAccueil',
                         'sejour',         (r.dossier_json::jsonb) -> 'sejour',
                         'financials',     (r.dossier_json::jsonb) -> 'financials') end,
    'logements',       case
                         when not v.visible then null
                         when v.signe then to_jsonb(p.logements)  -- document signé : affiché tel quel
                         else (
                           select coalesce(jsonb_agg(x.nom order by x.rang), '[]'::jsonb)
                             from jsonb_array_elements_text(coalesce(to_jsonb(p.logements), '[]'::jsonb)) with ordinality as x(nom, rang)
                            where x.nom not in ('Clos Josette', 'Sous les toits')
                              -- Archipel : seulement si une ligne comprise au devis la mentionne
                              and (x.nom <> 'Archipel' or jsonb_path_exists(r.dossier_json::jsonb,
                                '$.financials.lines[*] ? (@.type == "pricing" && @.label like_regex "archipel" flag "i" && !(@.option == true) && @.qty.double() > 0)', '{}', true))
                         ) end,
    'rooming',         case when not v.visible or r.rooming_json is null then null else (r.rooming_json::jsonb) ->> 'lienSheet' end,
    'espace',          coalesce(r.espace_json, '{}'::jsonb)
  )
  from public.reservations r
  left join public.planning p on p.id::text = r.planning_id::text
  cross join lateral (
    select coalesce(r.espace_json, '{}'::jsonb) ? 'signature' as signe,
           (coalesce(r.espace_json, '{}'::jsonb) ? 'signature'
             or public.sejour_devis_pret(r.statut, r.dossier_json::text)) as visible
  ) v
  where length(coalesce(p_cle, '')) >= 20
    and r.espace_cle = p_cle
    and coalesce(r.est_archive, false) = false
$$;

create or replace function public.public_sejour_signer(p_cle text, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.reservations%rowtype;
begin
  select * into r from public.reservations
   where length(coalesce(p_cle, '')) >= 20 and espace_cle = p_cle and coalesce(est_archive, false) = false
   for update;
  if not found then return jsonb_build_object('ok', false, 'erreur', 'introuvable'); end if;
  if r.espace_json ? 'signature' then return jsonb_build_object('ok', false, 'erreur', 'deja_signe'); end if;
  if lower(coalesce(r.statut, '')) = 'annulé' then return jsonb_build_object('ok', false, 'erreur', 'annule'); end if;

  if not public.sejour_devis_pret(r.statut, r.dossier_json::text) then
    return jsonb_build_object('ok', false, 'erreur', 'devis_non_pret');
  end if;

  update public.reservations set
    espace_json = coalesce(espace_json, '{}'::jsonb) || jsonb_build_object('signature', jsonb_build_object(
      'nom',        left(p ->> 'nom', 120),
      'le',         now(),
      'ip',         left(p ->> 'ip', 64),
      'navigateur', left(p ->> 'ua', 300),
      'empreinte',  left(p ->> 'empreinte', 80),
      'version',    left(p ->> 'version', 40),
      'image',      left(p ->> 'image', 90000))),
    statut = case when lower(coalesce(statut, '')) in ('à traiter', 'devis envoyé') then 'devis signé' else statut end
  where id = r.id;

  if r.planning_id is not null then
    update public.planning set statut = 'Confirmé'
     where id::text = r.planning_id::text and coalesce(statut, '') not in ('Annulé', 'Archivé');
  end if;
  return jsonb_build_object('ok', true, 'id', r.id);  -- id : pour l'alerte mail, le Worker ne le renvoie pas au client
end
$$;

commit;
