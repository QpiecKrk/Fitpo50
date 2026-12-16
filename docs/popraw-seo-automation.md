# Popraw SEO — automatyzacja po zatwierdzeniu

## Interfejs użytkownika

Użytkownik podaje tylko `popraw-seo`, a po raporcie zatwierdza konkretne ID. Nie musi znać ani uruchamiać komend technicznych. Akceptacja ID pozwala agentowi przygotować i zwalidować paczkę lokalnie, po czym agent raportuje wynik; nie jest zgodą na commit, push, deploy ani IndexNow.

1. przegląd redakcyjny zakresu zmian oraz przygotowanie konkretnych tekstów i `data/reports/popraw-seo-patches.json`,
2. kontrola SHA-256 wszystkich plików oraz dry-run,
3. atomowe `popraw-seo:apply`,
4. PDF, `_site`, sitemap i pełne walidatory; `dateModified`, widoczna data „Aktualizacja” oraz sitemap `lastmod` zmieniają się tylko przy istotnej zmianie tekstu zgodnie z [ARTICLE_STANDARD](../ARTICLE_STANDARD.md#pełna-walidacja-po-popraw-seo). Owinięcie istniejącego tekstu linkiem na stronie źródłowej zachowuje datę; nowe zdanie „Zobacz także” z linkiem zmienia tekst i datę,
5. raport lokalnego wyniku i oczekiwanie na osobne „tak” użytkownika w czacie,
6. po tym „tak”: commit, `git push` i monitorowanie automatycznego workflow produkcyjnego,
7. IndexNow wyłącznie po osobnym „tak” użytkownika; lista 1–3 URL-i do GSC dopiero po `LIVE_DEPLOYED_AND_VALIDATED`.

Jeśli dowolny etap nie może się zakończyć, agent nie pomija go i nie ogłasza sukcesu. Zwraca `BLOCKED` z nazwą etapu, przyczyną, cofniętymi zmianami i konkretnym działaniem naprawczym.

Każdy zmieniany artykuł przechodzi pełne bramki automatyczne; przegląd redakcyjny obejmuje zmieniony tekst, a potrzebna ocena wizualna obrazy i komponenty zgodnie z [kanonicznym standardem](../ARTICLE_STANDARD.md#pełna-walidacja-po-popraw-seo). Wygląd zatwierdza Grzegorz. `reason` i `basis` dokumentują podstawę każdej operacji. Sam PASS HTML nie wystarcza.

## Kontrakt zatwierdzonego patcha

Manifest ma status `AWAITING_USER_APPROVAL`, `version: 1`, `source_hashes` i `items`. Każda operacja jest `replace_exact` i zawiera:

- dokładne `before` oraz zatwierdzone `after`,
- `reason`,
- co najmniej jedną podstawę `basis`: `GSC_QUERY`, `SOURCE`, `ARTICLE_FACT`, `SAFETY_RULE` albo `INTERNAL_LINK_MAP`,
- zmiana widocznego tekstu lub danych strukturalnych wymaga `SOURCE` z HTTP(S) URL w `url` albo `value`; to konserwatywna kontrola dowodów, również dla zmian bez liczb,
- FAQ patcha zawiera `answer_blocks` i `faq_research` według wspólnego kontraktu Pisarza (wyłącznie GSC/PAA/autocomplete); pytania z HTML i JSON-LD muszą mieć udokumentowane pochodzenie,
- nowe linki wymagają istniejącego celu oraz krawędzi w `data/crosslink-suggestions/<source-slug>.json` lub `data/reports/link-topology-report.json`; dotyczy to też absolutnych URL-i FitPo50,
- `operation.file` nie może modyfikować celu należącego do innego ID manifestu; podmiana całego dokumentu HTML jest zabroniona,
- opcjonalny `file`, gdy zmiana dotyczy strony źródłowej linkującej do targetu.

Automat blokuje placeholdery, dawny generyczny akapit `safe-links`, nieistniejące cele linków, niezgodny hash, fragment występujący zero lub więcej niż jeden raz oraz ID spoza manifestu.

Przed promocją stagingu artykuł wymaga raportu `data/reports/article-preview/<slug>.json` w kontrakcie `version=3`. Dla zmian wyłącznie tekstowych bez zmiany obrazów i układu wystarcza `TECHNICAL_PASS` z udokumentowanym dziedziczeniem niezmienionych obrazów. Pozostałe zmiany oraz centra wymagają kontroli wizualnej zgodnie z `ARTICLE_STANDARD.md`.

## Stany

- `AWAITING_USER_APPROVAL` — raport lub patch czeka na akceptację.
- `APPLIED_VALIDATED_AWAITING_GIT_PUSH` — lokalny komplet przeszedł render i walidatory.
- `COMMITTED_LOCALLY_AWAITING_LIVE_DEPLOYMENT` — manifest wersji oczekiwanej na produkcji.
- `LIVE_DEPLOYMENT_INCOMPLETE` — produkcja nie odpowiada zatwierdzonej wersji; lista GSC pozostaje pusta.
- `LIVE_DEPLOYED_AND_VALIDATED` — potwierdzono HTTP 200, canonical, `dateModified`, zatwierdzoną treść, sitemap i PDF.

Końcowe artefakty to `data/reports/gsc-live-submit-queue.json` i `.txt`. Workflow GitHub publikuje je także jako artefakt `popraw-seo-gsc-live` i w swoim podsumowaniu.
# Staging i wznowienie

Zatwierdzony apply przygotowuje zarządzany staging. Zakres zmian określa, czy wystarcza `TECHNICAL_PASS`, czy potrzebny jest przegląd wizualny; `article-preview-report-check --require-render-files` sprawdza hashe przed promocją. Pełny kontrakt centrów opisuje [topic-center-pipeline.md](topic-center-pipeline.md).
