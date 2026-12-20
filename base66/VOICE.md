# Base66 A3+ · 20 dicembre 2026

Candidato per GlobaLeaks 5.0.101, basato sulla stessa variante backend del 19 dicembre. Si applica a tutti i campi Voce serviti da questo client. L'attivazione del questionario resta separata per sito. Nessuna trascrizione, nessuna chiamata a servizi di riconoscimento vocale.

Il registratore mantiene il microfono a monte del vocoder Web Audio. MediaRecorder riceve solo il segnale A a 24 bande con inviluppo a 30 Hz e deformazione logaritmica massima di 0,16. Il browser decodifica il risultato a 24 kHz. Un worker monouso regolarizza il ritmo e applica A3+ a 165 Hz fissi con fattore spettrale 1,06. La policy Trusted Types aggiunge un solo percorso locale. L'anteprima e Flow usano lo stesso WAV mono PCM16 senza metadati aggiuntivi. Accento, parole e contesto possono identificare chi parla. Il browser e il sistema operativo possono conservare copie temporanee.

La durata di acquisizione è limitata a dieci minuti, con un piccolo margine per il codec. L'uscita può essere più lunga. Verificare il limite del sito sul file effettivo prima dell'invio. Dieci minuti di WAV a 24 kHz occupano circa 27,5 MiB. Se il formato non è supportato, l'audio è insufficiente, il worker fallisce o la dimensione supera il limite, riprovare con una nuova registrazione. Nessun recupero automatico dell'audio intermedio.

## Compilazione e prova privata

Usare un checkout pulito di questo commit su Linux amd64 con Node.js 24, npm, brotli, coreutils e Docker. La build Grunt upstream recupera dipendenze e font in fase di compilazione. Usare un ambiente di build separato dal server, privo di segreti e dati reali. Dalla radice del repository eseguire

```sh
sh base66/build-voice.sh &&
docker build --platform linux/amd64 -f base66/Dockerfile -t base66-globaleaks:5.0.101 . &&
docker build --platform linux/amd64 -f base66/Dockerfile.voice -t "base66-globaleaks:voice-$(git rev-parse --short=12 HEAD)" .
```

Per eseguire solo i test sintetici senza dipendenze esterne

```sh
node base66/tests/voice_a3plus_test.mjs --long --24k
node base66/tests/voice_recorder_test.mjs
```

Il secondo test simula interfacce browser, Angular e Flow. La build esegue anche la verifica del bundle e dei file Brotli. Conservare commit, manifest client/voice.sha256 e identificativo immutabile dell'immagine insieme. Prima dell'uso verificare le risorse realmente servite, l'anteprima, la revoca del permesso, il consenso, l'invio con sola voce, il riascolto del destinatario e la cancellazione su dispositivi reali. Riprovare anche il flusso scritto. Il cambio di ramo non installa il client. Mantenere la versione precedente disponibile per il ripristino.

## Sorgenti

Mantenere gli avvisi e le condizioni del progetto originale. Per ciascuna installazione associare ai link di licenza, archivio sorgente e istruzioni di compilazione la revisione esatta usata, senza affidarsi a un ramo mobile. Vedere [licenza](../LICENSE) e [note del backend](README.md).
