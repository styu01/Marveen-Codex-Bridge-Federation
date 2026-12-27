# Marveen Codex Bridge 0.4.0

A 0.4.0 egyetlen Codex-ügynök helyett legfeljebb tízet kezel, és a 0.3.5 óta
készült összes biztonsági és stabilitási javítást (0.3.6 és 0.3.15 között) is
tartalmazza.

## Újdonságok

- **Több ügynök:** legfeljebb 10, egyszerre 3 futó feladat. Ügynökönként egy
  feladat fut, a többi sorban vár. Ügynök létrehozható, szüneteltethető és
  archiválható.
- **Beállítás újraindítás nélkül:** modell, effort, utasítás és skill
  ügynökönként állítható, a többi ügynök közben tovább dolgozik.
- **Dashboard:** ügynökkártyák, szerkesztő, skillek, auditnapló és kézi lezárást
  igénylő futások.
- **Admin API:** `GET/POST /v1/agents`, `PATCH /v1/agents/:id`,
  `POST /v1/agents/:id/archive`, `GET/POST /v1/skills`,
  `PUT /v1/agents/:id/skills`. Módosításhoz `Idempotency-Key` és `If-Match`
  kell. A régi `PUT /v1/dashboard/agent-settings` megszűnt (410).
- **Skillek ügynökönként**, hash-sel ellenőrzött könyvtárból.
- **Webes olvasás** ügynökönként kapcsolható (`webSearchEnabled`). Csatlakozóval
  (például Gmail) együtt nem engedélyezett.
- **60 perces feladatkorlát** a korábbi 45 helyett.

## Biztonság

- Minden ügynöknek saját jogosultsági profilja, munkakönyvtára és
  beszélgetési szála van. A titkokat és a híd saját adatait nem olvashatja.
- Csak a listán szereplő feladó adhat munkát (`allowedSenders`), alapból csak a
  saját Marveen-rendszer főügynöke.
- A csatlakozók csak a tulajdonos ügynökétől érkező feladatnál élnek.
- Bizonytalan kimenetelű futás soha nem indul újra magától.
- Az eszközlistát a híd minden feladat előtt és közben is ellenőrzi.

## Frissítés 0.3.5-ről

1. Állítsd le a hidat, és készíts másolatot a konfigurációról és az adatokról.
2. Futtasd a két konfiguráció-átalakítót egymás után. A forrásfájl változatlan
   marad, a kimenet mindig új fájl.

   ```bash
   node scripts/migrate-config-0.3.6.mjs <régi config> <köztes config>
   node scripts/migrate-config-0.4.0.mjs <köztes config> <új config>
   ```

3. `npm ci`, majd a systemd egységben a kiadás útvonala és `TimeoutStopSec=3900`.
4. Az új ügynököket a dashboardon hozd létre. A `config/` mappában három
   mintautasítás van, ezeket írd át a saját igényeid szerint.

**Visszalépésnél** a 0.3.x-et mindig a frissítés előtti konfigurációval indítsd,
a 0.4.0 által módosított fájllal ne.

## Követelmények

Node.js 22 (a systemd egység a 22.23.1-et használja) és Codex CLI 0.171.0.
