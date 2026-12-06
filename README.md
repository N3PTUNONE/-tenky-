# Účtenky

Webová aplikace (PWA) pro iPhone i Android na ukládání a vyhledávání účtenek.

- **Přidání účtenky:** vyfocení, výběr z fotek, soubor (PDF, faktura, e-mail `.eml`, HTML, e-faktura ISDOC), vložení textu z e-mailu, nebo ruční zadání.
- **Dlouhé účtenky:** vyfoťte je po částech (nebo vyberte více fotek najednou). Text se spojí, opakující se řádky na hranici fotek se vezmou jen jednou.
- **Kontrola kvality:** rozmazanou nebo tmavou fotku aplikace odmítne a požádá o novou (jde ji i přesto použít).
- **Automatické rozpoznání:** text se přečte přímo v telefonu (Tesseract, čeština + angličtina; fotka se ořízne na papír a vyrovná se stín). U PDF z e-shopů se text čte rovnou. Aplikace doplní prodejce, IČO, číslo dokladu, datum nákupu (u faktur DUZP), celkovou částku (i z QR platby), měnu, položky a kategorii. U faktur bere dodavatele, ne odběratele.
- **Úspora místa:** fotky se ukládají zmenšené (max. 1600 px, JPEG obvykle do 400 kB).
- **Vyhledávání:** stačí napsat cokoli – název zboží, prodejce, částku („2490“ nebo „128,50“), datum, měsíc („březen“), poznámku nebo štítek. Diakritika ani velká písmena nevadí.
- **Přehled útrat:** útrata za měsíc, posledních 6 měsíců, podle kategorií a nejčastější obchody.
- **Sdílení:** odkaz a QR kód na aplikaci; přeposlání účtenky (fotka/PDF + rozpoznané údaje) přes Zprávy, Mail, WhatsApp…
- **Záloha:** automaticky na Google Disk do složky „Účtenky“, ruční záloha do souboru, export do CSV (Excel).
- **Offline:** funguje i bez internetu, data jsou uložená v telefonu.
- **Záruky:** u každé účtenky se nastaví záruka (elektronika 24 měsíců automaticky), aplikace upozorní na brzy končící záruky.
- **Zámek aplikace:** PIN a volitelně Face ID / otisk prstu, zamknutí po odchodu z aplikace.
- **Export pro účetní:** jeden ZIP se všemi fotkami a PDF za měsíc/rok a tabulkou pro Excel.
- **Rozpočty:** měsíční limit pro každou kategorii, upozornění při 80 % a při překročení.
- **Duplicity:** při ukládání aplikace pozná, že stejnou účtenku už máte.
- **Filtry:** období, částka, štítek, řazení, jen zboží v záruce.
- **Historie cen:** klepnutím na položku uvidíte, kolik stála v jiných obchodech.
- **Předplatné:** aplikace najde pravidelné platby a spočítá roční náklady.
- **Vrácené zboží:** vrácené položky nebo celý nákup se odečtou z útraty.
- **Sdílená domácnost:** dva telefony se stejným Google účtem si účtenky slučují a u každé je vidět, kdo ji přidal.
- **Jazyky:** čeština, slovenština, angličtina, němčina a ukrajinština (Nastavení → Jazyk).

**Faktura nebo účtenka z e-mailu na iPhonu:** PDF přílohu podržte → *Uložit do Souborů* → v aplikaci *Soubor*.
Když e-mail přílohu nemá (potvrzení objednávky v textu), zkopírujte text e-mailu a v aplikaci zvolte *Z e-mailu*.

## Instalace na iPhone

1. V **Safari** otevřete adresu aplikace (např. `https://<uživatel>.github.io/uctenky/`).
2. Klepněte na tlačítko **Sdílet** (čtvereček se šipkou) → **Přidat na plochu**.
3. Spouštějte aplikaci vždy z ikony na ploše. (Data uložená v aplikaci na ploše Safari nemaže.)

První rozpoznání textu chvíli trvá (stahuje se ~10 MB jazykových dat), pak už funguje i offline.

(Přímé „Sdílet do Účtenky“ z jiné aplikace iPhone webovým aplikacím nedovoluje. Na Androidu to funguje.)

## Nastavení zálohy na Google Disk (jednorázově, zdarma)

1. Otevřete <https://console.cloud.google.com/> a přihlaste se svým Google účtem.
2. Nahoře **Vybrat projekt → Nový projekt**, název třeba „Uctenky“ → Vytvořit.
3. **APIs & Services → Library**, vyhledejte **Google Drive API** → **Enable**.
4. **APIs & Services → OAuth consent screen** (Google Auth Platform):
   - Typ uživatelů **External**, název aplikace „Účtenky“, váš e-mail.
   - V části **Audience / Test users** přidejte svůj Gmail.
   - V části **Data access** přidejte oprávnění `.../auth/drive.file`.
5. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Typ **Web application**.
   - **Authorized JavaScript origins:** adresa webu bez cesty, např. `https://<uživatel>.github.io`.
   - Vytvořit a zkopírovat **Client ID** (končí `.apps.googleusercontent.com`).
6. V aplikaci **⚙️ Nastavení → Google Client ID** vložit, **Uložit** a **Připojit Google Disk**.

Client ID není tajné heslo, je v pořádku, že je uložené v aplikaci.
Přihlášení ke Googlu platí hodinu. Když vyprší, aplikace ukáže lištu „Záloha čeká“ – stačí na ni klepnout.

## Android (APK)

APK se sestaví samo přes GitHub Actions při každé změně ve složce `android/` a objeví se v
[Releases](https://github.com/N3PTUNONE/-tenky-/releases/tag/android) jako `Uctenky.apk`.
Je to tenký obal (Trusted Web Activity) kolem webové verze, takže se aplikace aktualizuje sama z webu.

- **Trvalý podpis:** v GitHubu *Settings → Secrets and variables → Actions → New repository secret*,
  název `ANDROID_KEYSTORE_PASSWORD`, hodnota = heslo ke klíči (máte ho mimo repozitář). Bez něj se APK podepíše zkušebním klíčem.
- **Bez adresního řádku:** soubor `android/assetlinks.json` nahrajte do repozitáře `N3PTUNONE.github.io`
  jako `.well-known/assetlinks.json` (a zapněte v něm GitHub Pages).

## Bezpečnost

- Účtenky jsou uložené jen ve vašem telefonu a na vašem Google Disku. Žádný jiný server je nevidí.
- Rozpoznávání textu běží v telefonu, nic se neposílá ven.
- Aplikace má na Disku oprávnění `drive.file`: vidí jen soubory, které sama vytvořila, ne zbytek Disku.
- Stránka má přísnou bezpečnostní politiku (CSP): může mluvit jen se sebou a s Googlem.
- Kdo zná adresu aplikace, uvidí jen prázdnou aplikaci, ne vaše data.
- Doporučení: zapněte si u Google účtu dvoufázové ověření a mějte na iPhonu zámek obrazovky.

## Pro vývojáře

Čisté HTML/CSS/JS bez sestavování. Knihovny jsou ve `vendor/` (tesseract.js 7 a pdf.js 5 – Apache 2.0, qrcode-generator – MIT).

```bash
npx http-server -p 8080       # spuštění lokálně
node --test tests/*.mjs       # testy rozpoznávání a vyhledávání
```

Android APK lze později vytvořit zabalením této PWA (Bubblewrap / PWABuilder, TWA).
