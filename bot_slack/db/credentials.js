/**
 * Credenziali del service account Firebase, cercate in quest'ordine:
 * 1. FIREBASE_CREDENTIALS: il JSON compatto su una riga (in Docker, dove il file non
 *    entra nell'immagine)
 * 2. GOOGLE_APPLICATION_CREDENTIALS: il percorso del file, la variabile standard delle
 *    librerie Google (un percorso relativo parte dalla cartella da cui si avvia il bot)
 * 3. il file scaricato da Firebase nella cartella del bot, col nome che gli da' Firebase
 *    (<progetto>-firebase-adminsdk-<id>.json): .gitignore e .dockerignore lo escludono
 * File identico in bot_ds e bot_slack.
 */

const fs = require('fs');
const path = require('path');

const BOT_DIR = path.join(__dirname, '..');
// stesso schema di .gitignore e .dockerignore
const KEY_FILE = /firebase-adminsdk.*\.json$/;

/**
 * @param {Object} env - di solito process.env
 * @param {string} dir - cartella in cui cercare il file scaricato da Firebase
 * @returns {Object} il service account, da passare a admin.credential.cert()
 */
function loadServiceAccount(env = process.env, dir = BOT_DIR) {
    if (env.FIREBASE_CREDENTIALS) {
        try {
            return JSON.parse(env.FIREBASE_CREDENTIALS);
        } catch {
            // niente e.message: il messaggio di JSON.parse riporta un pezzo della chiave privata
            throw new Error('FIREBASE_CREDENTIALS is not valid JSON: put the compact JSON on one line');
        }
    }

    let file = env.GOOGLE_APPLICATION_CREDENTIALS;
    if (!file) {
        const found = fs.readdirSync(dir).filter(name => KEY_FILE.test(name));
        if (found.length > 1) {
            throw new Error(`Found ${found.length} Firebase key files in ${dir} (${found.join(', ')}): set GOOGLE_APPLICATION_CREDENTIALS to the one to use`);
        }
        if (!found.length) {
            throw new Error(`Firebase credentials missing: set FIREBASE_CREDENTIALS or GOOGLE_APPLICATION_CREDENTIALS, or put the service account JSON downloaded from Firebase in ${dir}`);
        }
        file = path.join(dir, found[0]);
    }

    let text;
    try {
        text = fs.readFileSync(path.resolve(file), 'utf8');
    } catch (err) {
        throw new Error(`Can't read the Firebase key file ${file} (${err.code ?? err.message})`);
    }
    try {
        return JSON.parse(text);
    } catch {
        // come sopra: il testo dell'errore conterrebbe un pezzo della chiave
        throw new Error(`The Firebase key file ${file} is not valid JSON`);
    }
}

module.exports = { loadServiceAccount };
