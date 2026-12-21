# DJIMIT-FORMAL-014 | Controle van leeruitkomsten

**GO voor lokale controle van bewijs. HOLD voor vervanging, promotie en uitspraken over leerwinst.** Zie [de vooraf vastgelegde criteria](protocol.md). Er is geen nieuwe actieve route, achtergrondtaak of leerregel. De CLI vereist expliciet `--shadow`. De applicatie blijft de bestaande regels gebruiken, waaronder de aparte observatieperiode voor merge survival.

## Reproductie

Node 22 en de gelockte workspaces uit de werkbranch. De Python-meting gebruikt alleen de standaardbibliotheek. Voer de offline vergelijking uit met een vertrouwde, consistente SQLite-kopie op een afgeschermde machine. Gebruik geen losse kopie van een actief databasebestand met uitstaande WAL-wijzigingen.

~~~sh
npm run test -w @djimitflo/server -- learning-replay.test learning-history.test skill-artifact-evolution.test
python3 -B scripts/formal-014-coverage.py "$SNAPSHOT"
node --import tsx scripts/formal-014-replay.ts --shadow "$SNAPSHOT"
node --import tsx scripts/formal-014-replay.ts --shadow "$SNAPSHOT" "$RESULTS" "$ASSIGNMENTS" "$REVIEWED_SHA256"
~~~

De eerste CLI-vorm telt maximaal 1.000 kandidaten voor versiereconstructie. Dezelfde makerlease, run, capability, SHA-256-digest en precies één passende skill- en runverwijzing zijn vereist. Dit reconstrueert de genoemde routeversie. Het levert geen bewijs van werkelijk gebruik. De database wordt nooit bijgewerkt.

De tweede vorm controleert onafhankelijke toewijzingen tegen uitvoering, beoordeling en uitkomst. Lever per bestand maximaal 8 MiB aan. De [testfixture](../../../packages/server/src/__tests__/learning-replay.test.ts) laat het invoerformaat zien. De [implementatie](../../../packages/server/src/services/learning-replay.ts) beschrijft de precieze schema's.

* RESULTS is JSON met baseline, candidate en followups (0 tot 9). Elke proef heeft agent, version, agentBuild, evaluator, rubric, permissions, model, budget, corpus, started, finished en cases. Identiteiten vanaf agentBuild tot en met corpus zijn 64 hextekens in kleine letters. Tijden zijn gehele UTC-milliseconden. finished is de laatste voltooiing in de proef. Gebruik 30 tot 200 unieke gevallen per proef.
* Elk geval bevat caseId, specialty, initialState (digest), lease en cost. Gebruik null bij ontbrekende kosten. Anders bevat cost de velden currency (EUR of USD), complete en lines met unieke id en gehele micros per regel. Alle pogingen en herstel tellen mee. De CLI valideert de vorm en voorkomt dubbeltelling van dezelfde regel-ID. De volledigheid en werkelijke bedragen blijven externe aannames.
* ASSIGNMENTS is een afzonderlijke JSON-lijst van vooraf vastgelegde opdrachten. Elke rij bevat de proefvelden behalve finished en cases, plus task, lease, caseId, specialty, initialState, assignedAt, sourceRevision en checkNames. De beoordelaar moet deze gegevens onafhankelijk bewaren. Pin de hash buiten het schrijfbereik van de maker. Een bestand en een hash die dezelfde maker kan vervangen geven geen onafhankelijk bewijs. Er is geen productieproces toegevoegd dat zulke gegevens uitgeeft.
* De SQLite-kopie moet de oorspronkelijke controles, bronversies, agenten, taken, leases en tijdstempels bevatten. De beoordelaar moet verschillen van beide vergeleken agenten. Andere identifiers bewijzen geen organisatorische of modelonafhankelijkheid. De controle gebruikt de bestaande executionReceipt en taskTrace. Een expliciete mislukking vereist een afwijzing en een controle met status fail en exitcode 1. Ontbrekende of tegenstrijdige gegevens leveren geen geldige score op.

## Interpretatie en grenzen

REJECT betekent dat ten minste één eerder geslaagd geval verloren ging. REVIEW_ONLY betekent een voorschot op basis van gepaarde gevallen zonder waargenomen verlies. NO_GAIN betekent geen extra geslaagde gevallen. INSUFFICIENT voorkomt een conclusie bij onvolledige koppeling. Een herhaling die een eerder succes verliest, blijft zichtbaar ondanks een latere betere meting. Ontbrekende vensters geven PENDING of UNKNOWN. retained blijft null tot de vereiste waarnemingen beschikbaar zijn of terugval is vastgesteld. Met 30 gevallen is statistische superioriteit niet aangetoond. Dezelfde testset over tijd meet behoud op die set. Generalisatie vereist een onafhankelijke holdout.

Alleen expliciete invoer wordt gelezen. De vergelijking geeft uitsluitend aggregaten terug. Metingen kunnen bij ontbrekende tabellen, ongeldige JSON of niet-passende hashes worden afgebroken. Stoppen met de CLI volstaat voor rollback. Er is geen migratie. Bewaar geen ruwe ijkbestanden, taakbeschrijvingen of productiegegevens bij de code.
