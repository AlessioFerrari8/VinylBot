/**
 * VinylBot - Bot Discord per il gioco di indovinelli di canzoni Spotify
 * 
 * Punto di ingresso principale che:
 * - Carica le variabili d'ambiente e la configurazione di Discord/Spotify
 * - Inizializza il client del bot Discord e carica i comandi slash
 * - Configura il server Express per la gestione del callback OAuth di Spotify
 * - Registra i comandi con Discord e gestisce le interazioni
 */

require('dotenv').config();

// Un errore isolato (stream audio fallito, chiamata Firestore/Spotify rigettata...) non
// deve buttare giù l'intero processo: su un deploy single-instance significherebbe tutti
// i server giù insieme per un problema di un round in un server solo.
process.on('unhandledRejection', (err) => {
  console.error('[Unhandled Rejection]', err);
});
process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]', err);
});

const spotify = require('./spotify/client');
const database = require('./db/firestore');
const { MessageFlags } = require('discord.js');
const { buildPlayerCard } = require('./spotify/playerUI');


// Load environment variables
const discord_token = process.env.DISCORD_TOKEN
const discord_client = process.env.DISCORD_CLIENT_ID
const spotify_client = process.env.SPOTIFY_CLIENT_ID
const spotify_secret = process.env.SPOTIFY_CLIENT_SECRET
const spotify_redirect = process.env.SPOTIFY_REDIRECT_URI

// Moduli Discord.js
const { Client, GatewayIntentBits, Collection, REST, Routes } = require('discord.js')

// Crea il client del bot Discord. L'unico intent privilegiato e' MessageContent, per
// leggere le risposte in chat: va attivato nel Developer Portal, altrimenti Discord
// rifiuta il login ("Used disallowed intents"). GuildMembers non serve: chi e' in
// vocale arriva con i voice state, e il backfill dei nomi chiede un membro alla volta
// via REST (guild.members.fetch(id)), che non richiede l'intent.
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,  // per entrare in vocale
  ]
});

// Inizializza la collezione di comandi
client.commands = new Collection()

// Modulo file system per caricare i comandi
const fs = require('fs');

// Carica tutti i file di comandi dalla directory commands
const commandFiles = fs.readdirSync('./commands').filter(f => f.endsWith('.js'))

// prendo i singoli comandi
for (const file of commandFiles) {
  const commandModule = require(`./commands/${file}`)

  // gestisci sia array di comandi che singoli comandi
  const commands = Array.isArray(commandModule) ? commandModule : [commandModule];

  for (const command of commands) {
    if (command && command.data && command.data.name) {
      client.commands.set(command.data.name, command);
    }
  }
}


// Evento bot pronto
client.once('clientReady', async () => {
  console.log(`Bot running on ${client.user.tag}`);
  await registerCommands();

  // nomi per la classifica del sito, per chi ha fatto punti prima che li salvassimo
  database.backfillProfiles(async (guildId, userId) => {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return {};
    const member = await guild.members.fetch(userId).catch(() => null);
    const user = member?.user ?? await client.users.fetch(userId).catch(() => null);
    return { name: member?.displayName ?? user?.globalName ?? user?.username, serverName: guild.name };
  }).catch(err => console.error('[backfill]', err));
});

// debug della connessione vocale, spento di default: i pacchetti completi contengono
// token e session id, quindi si logga solo il tipo e il server
if (process.env.DEBUG_VOICE) {
  client.on('raw', (packet) => {
    if (packet.t === 'VOICE_SERVER_UPDATE' || packet.t === 'VOICE_STATE_UPDATE') {
      console.log('[voice debug]', packet.t, packet.d?.guild_id);
    }
  });
}

/**
 * Gestisce le interazioni dei comandi slash
 * @event interactionCreate
 */
client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const command = client.commands.get(interaction.commandName);
  if (!command) return;

  try {
    await command.execute(interaction);
  } catch (err) {
    console.error(err);
    if (interaction.replied) {
      await interaction.editReply({ content: 'Error!', flags: MessageFlags.Ephemeral });
    } else if (interaction.deferred) {
      await interaction.editReply({ content: 'Error!', flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content: 'Error!', flags: MessageFlags.Ephemeral });
    }
  }
});

// Server Express per il callback OAuth di Spotify
const express = require('express');
const { createRouter, escapeHtml } = require('./web/api');
const app = express()

// dietro l'ingress della Nest: senza questo tutte le richieste avrebbero lo stesso IP
// e il rate limit delle API sarebbe uno solo per tutti
app.set('trust proxy', 1);
app.disable('x-powered-by');

// classifiche e card per il sito, pagina di condivisione con l'immagine OG
app.use(createRouter());

/**
 * Endpoint di callback OAuth di Spotify
 * Riceve il codice di autorizzazione e lo state dal redirect di Spotify
 * Scambia il codice con i token di accesso/refresh
 * @route GET /callback
 * @param {string} code - Codice di autorizzazione Spotify
 * @param {string} state - Nonce monouso generato da getAuthUrl (non lo userId)
 * @param {string} error - Messaggio di errore se l'utente ha negato l'autorizzazione
 */
app.get('/callback', async (req, res) => {
  const { code, state, error } = req.query;

  // solo un nonce emesso da /auth, non scaduto e mai usato: lo userId arriva da li',
  // non dalla query, cosi' nessuno puo' collegare il suo Spotify all'account di un altro
  const userId = spotify.consumeAuthState(state);
  if (!userId) return res.status(400).send('<h2>This link is invalid or expired. Run /auth again.</h2>');

  if (error) return res.status(400).send(`<h2>Error: ${escapeHtml(error)}</h2>`);
  if (typeof code !== 'string' || !code) return res.status(400).send('<h2>Missing data!</h2>');

  try {
    await spotify.handleCallback(userId, code);
    res.send(`
    <html>
      <head>
        <title>Success!</title>
        <style>
          body { 
            margin: 0; 
            height: 100vh; 
            display: flex; 
            align-items: center; 
            justify-content: center; 
            background-color: #f8f9fa; 
            font-family: -apple-system, system-ui, sans-serif;
          }
          .card {
            text-align: center;
            background: #ffffff;
            padding: 40px;
            border-radius: 16px;
            box-shadow: 0 10px 25px rgba(0,0,0,0.05);
            max-width: 350px;
            width: 90%;
          }
          .checkmark {
            color: #1DB954;
            font-size: 60px;
            line-height: 1;
            margin-bottom: 20px;
          }
          h1 { 
            color: #191414; 
            font-size: 22px;
            margin: 0 0 10px 0; 
            font-weight: 700;
          }
          p { 
            color: #666; 
            font-size: 15px;
            margin: 0;
            line-height: 1.4;
          }
          .timer {
            margin-top: 25px;
            color: #b3b3b3;
            font-size: 12px;
            text-transform: uppercase;
            letter-spacing: 1px;
          }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="checkmark">✓</div>
          <h1>Connected!</h1>
          <p>Your Spotify account is now linked.<br>You can safely close this window.</p>
          <div class="timer">Closing automatically...</div>
        </div>
        <script>setTimeout(() => window.close(), 4000);</script>
      </body>
    </html>
    `);
  } catch (err) {
    console.error('[callback] Spotify token exchange failed:', err.message);
    res.status(502).send('<h2>Error while authenticating. Retry /auth.</h2>');
  }
});

/**
 * Endpoint di health check per la pagina /status del sito
 * Riporta lo stato reale della connessione a Discord, non solo che il server è vivo
 * @route GET /health
 */
app.get('/health', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*'); // la fetch parte dal dominio del sito
  res.json({
    status: client.isReady() ? 'online' : 'degraded',
    ping: client.ws.ping,       // latenza websocket verso Discord (ms, -1 se non ancora misurata)
    uptime: process.uptime(),   // secondi da quando il processo è partito
  });
});

// ascolto su tutte le interfacce
app.listen(process.env.PORT || 8888, '0.0.0.0', () => {
  console.log(`Server listening on http://0.0.0.0:${process.env.PORT || 8888}`);
});

/**
 * Registra tutti i comandi slash con Discord
 * Recupera le definizioni dei comandi da tutti i file e li registra globalmente
 * @async
 * @function registerCommands
 */
async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

  // Determina la route (globale o per server specifico)
  const route = process.env.GUILD_ID
    ? Routes.applicationGuildCommands(process.env.DISCORD_CLIENT_ID, process.env.GUILD_ID)
    : Routes.applicationCommands(process.env.DISCORD_CLIENT_ID);

  const commands = [];
  for (const file of commandFiles) {
    const commandModule = require(`./commands/${file}`);
    const cmds = Array.isArray(commandModule) ? commandModule : [commandModule];
    for (const cmd of cmds) {
      if (cmd && cmd.data) commands.push(cmd.data.toJSON());
    }
  }

  // il PUT sostituisce l'intera lista: i comandi rimossi spariscono da soli, senza
  // svuotarla prima (che lasciava il bot senza comandi per qualche istante)
  await rest.put(route, { body: commands });
  console.log('Commands registered');
}

// handler bottoni player
client.on('interactionCreate', async (interaction) => {

  if (interaction.isButton() && interaction.customId.startsWith('player:')) {
    const [, action, ownerId] = interaction.customId.split(':');

    // solo il proprietario del player può usarlo
    if (interaction.user.id !== ownerId) {
      return interaction.reply({ content: "This isn't your player!", flags: MessageFlags.Ephemeral })
    }

    try {
      // ack subito: le chiamate a Spotify possono sforare i 3s concessi da Discord
      await interaction.deferUpdate();

      let res;
      if (action === 'skip') res = await spotify.skip(ownerId);
      else if (action === 'previous') res = await spotify.previous(ownerId);
      else if (action === 'toggle') {
        // guardo stato attuale
        const now = await spotify.nowPlaying(ownerId)
        if (!now.success) {
          return interaction.followUp({ content: `Error: ${now.message}`, flags: MessageFlags.Ephemeral });
        }
        if (now.isPlaying) await spotify.pause(ownerId); else await spotify.resume(ownerId)
        // riuso lo stato già letto invertendo isPlaying: risparmio una chiamata API
        res = { ...now, isPlaying: !now.isPlaying }
      } else if (action === 'voldown' || action === 'volup') {
        const vol = await spotify.getVolume(ownerId);
        if (!vol.success) {
          return interaction.followUp({ content: `Error: ${vol.message}`, flags: MessageFlags.Ephemeral });
        }
        // aggiungo o tolgo 10 al volume
        const next = Math.max(0, Math.min(100, vol.volume + (action === 'volup' ? 10 : -10)))
        await spotify.setVolume(ownerId, next)
        res = await spotify.nowPlaying(ownerId)
      }
      if (!res?.success) {
        return interaction.followUp({ content: `Error: ${res?.message ?? 'something went wrong'}`, flags: MessageFlags.Ephemeral });
      }

      // aggiorno messaggio del player (niente nuovo messaggio)
      return interaction.editReply({
        components: [buildPlayerCard(res.track, { isPlaying: res.isPlaying, requestedBy: ownerId })],
      });
    } catch (error) {
       console.error(error)
       const msg = { content: 'Error!', flags: MessageFlags.Ephemeral };
       return interaction.deferred ? interaction.followUp(msg) : interaction.reply(msg);
    }
  }
})

// Effettua il login su Discord (registerCommands() viene chiamato nel clientReady event)
client.login(process.env.DISCORD_TOKEN);
