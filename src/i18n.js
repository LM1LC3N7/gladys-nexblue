// -----------------------------------------------------------------------------
// Runtime texts (English and French): device and feature names, the status of
// the integration, the answers of the buttons and the command errors. Never a
// value typed by the user (an address typed wrong is shown by its length) nor
// anything received from the charger but short checked values (serial number,
// model, numbers).
// -----------------------------------------------------------------------------

import { ROLE as R } from './constants.js';

const both = (en, fr) => ({ en, fr });

/** One language of a `{ en, fr }` text. */
export const word = (value, language) => (language === 'en' ? value.en : value.fr);

/** Two texts one after the other, in both languages. */
export const join = (a, b) => both(`${a.en} ${b.en}`, `${a.fr} ${b.fr}`);

/** "45 s", "5 min", "2 h", in both languages. */
export function age(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) return both(`${seconds} s`, `${seconds} s`);
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return both(`${minutes} min`, `${minutes} min`);
  const hours = Math.round(minutes / 60);
  return both(`${hours} h`, `${hours} h`);
}

export const DEVICE_NAME = both('NexBlue', 'NexBlue');

export const FEATURE_NAMES = {
  [R.STATUS]: both('Charge point status', 'État de la borne'),
  [R.CONNECTOR]: both('Connector', 'Connecteur'),
  [R.CHARGING_STATE]: both('Charging state', 'État de la charge'),
  [R.PLUGGED]: both('Vehicle plugged in', 'Véhicule branché'),
  [R.ERROR]: both('Error', 'Erreur'),
  [R.STOPPED]: both('Stopped over Modbus', 'Arrêtée par Modbus'),
  [R.FALLBACK]: both('Fallback limit applied', 'Limite de repli appliquée'),
  [R.POWER]: both('Charging power', 'Puissance de charge'),
  [R.CURRENT_L1]: both('Current L1', 'Courant L1'),
  [R.CURRENT_L2]: both('Current L2', 'Courant L2'),
  [R.CURRENT_L3]: both('Current L3', 'Courant L3'),
  [R.VOLTAGE_L1]: both('Voltage L1', 'Tension L1'),
  [R.VOLTAGE_L2]: both('Voltage L2', 'Tension L2'),
  [R.VOLTAGE_L3]: both('Voltage L3', 'Tension L3'),
  [R.ENERGY_INDEX]: both('Energy meter', 'Compteur d’énergie'),
  [R.SESSION_ENERGY]: both('Energy of the session', 'Énergie de la session'),
  [R.CURRENT_LIMIT]: both('Current limit set', 'Limite de courant réglée'),
  [R.STOP]: both('Stop charging', 'Arrêter la charge'),
  [R.START]: both('Start charging', 'Démarrer la charge'),
  [R.SET_CURRENT]: both('Charging current', 'Courant de charge'),
};

const kwh = (value) => `${Math.round(value * 1000) / 1000} kWh`;

export const T = {
  noHost: both(
    'Enter the IP address of the NexBlue charger in the configuration.',
    'Saisissez l’adresse IP de la borne NexBlue dans la configuration.',
  ),
  invalid: (length) =>
    both(
      `The address typed (${length} characters) is not a valid IPv4 address or host name.`,
      `L’adresse saisie (${length} caractères) n’est pas une adresse IPv4 ou un nom d’hôte valide.`,
    ),
  badUnit: both(
    'The Modbus unit id must be a whole number from 1 to 247 (200 by default): nothing is read nor sent.',
    'L’identifiant d’unité Modbus doit être un nombre entier de 1 à 247 (200 par défaut) : rien n’est lu ni envoyé.',
  ),
  configUnreadable: both(
    'The configuration could not be read from Gladys: tried again every 30 s.',
    'La configuration n’a pas pu être lue depuis Gladys : nouvel essai toutes les 30 s.',
  ),
  connecting: both('Connecting to the charger…', 'Connexion à la borne…'),
  waiting: (wait) =>
    both(
      `Next read of the charger in ${wait.en}.`,
      `Prochaine lecture de la borne dans ${wait.fr}.`,
    ),
  lastRead: (ago) => both(`Last read ${ago.en} ago.`, `Dernière lecture il y a ${ago.fr}.`),
  unreachable: (address, wait) =>
    both(
      `The charger does not answer on Modbus TCP at ${address} ("Modbus TCP" turned on in the NexBlue app? right unit id?). Next try in ${wait.en}.`,
      `La borne ne répond pas en Modbus TCP à l’adresse ${address} (« Modbus TCP » activé dans l’app NexBlue ? bon identifiant d’unité ?). Nouvel essai dans ${wait.fr}.`,
    ),
  failing: (reason, wait) =>
    both(
      `Reading the charger failed (${reason}). Next try in ${wait.en}.`,
      `La lecture de la borne a échoué (${reason}). Nouvel essai dans ${wait.fr}.`,
    ),
  noSerial: both(
    'The charger answers, but its serial number (input registers 16-27) cannot be read: nothing is published nor sent but a stop.',
    'La borne répond, mais son numéro de série (registres d’entrée 16-27) est illisible : rien n’est publié ni envoyé, sauf un arrêt.',
  ),
  connected: (serial, v) => {
    const parts = [];
    if (v[R.STATUS]) parts.push(v[R.STATUS]);
    if (v[R.POWER] !== undefined) parts.push(`${v[R.POWER]} W`);
    const limitEn = v.currentLimit === undefined ? '' : `, limit ${v.currentLimit} A`;
    const limitFr = v.currentLimit === undefined ? '' : `, limite ${v.currentLimit} A`;
    const model = v.model ? ` (${v.model})` : '';
    return both(
      `Connected to the NexBlue ${serial}${model}: ${parts.join(', ') || 'no state read'}${limitEn}.`,
      `Connecté à la NexBlue ${serial}${model} : ${parts.join(', ') || 'aucun état lu'}${limitFr}.`,
    );
  },
  missingBlocks: (list) => both(`Not read this time: ${list}.`, `Non lu cette fois : ${list}.`),
  noOrder: both(
    'The order of the 32-bit values is not known yet (the date of the charger is not set): power, currents and energy are not read, the current cannot be set; the stop works.',
    'L’ordre des valeurs 32 bits n’est pas encore connu (la date de la borne n’est pas réglée) : puissance, courants et énergie ne sont pas lus, le courant ne peut pas être réglé ; l’arrêt fonctionne.',
  ),
  orderUnsure: both(
    'The date of the charger is not set: the order of the 32-bit values is the one found before on this charger (values shown), but the current cannot be set until the date reads again; the stop works.',
    'La date de la borne n’est pas réglée : l’ordre des valeurs 32 bits est celui trouvé avant sur cette borne (valeurs affichées), mais le courant ne peut pas être réglé tant que la date ne se relit pas ; l’arrêt fonctionne.',
  ),
  heartbeatEnded: both(
    'Gladys no longer writes the current limit again: the charger applies its fallback limit at the end of its fallback timeout.',
    'Gladys ne réécrit plus la limite de courant : la borne applique sa limite de repli à la fin de son délai de repli.',
  ),
  oldFirmware: (firmware, minimum) =>
    both(
      `Firmware ${firmware} is older than ${minimum}, the first one NexBlue gives for this Modbus map: update the charger in the NexBlue app.`,
      `Le micrologiciel ${firmware} est antérieur au ${minimum}, le premier que NexBlue donne pour cette table Modbus : mettez la borne à jour dans l’app NexBlue.`,
    ),
  heartbeat: (amps, seconds, fallback, timeout) =>
    both(
      `Gladys writes the current limit ${amps} A again every ${seconds} s; if it stops, the charger applies its fallback limit${fallback === undefined ? '' : ` (${fallback} A)`}${timeout === undefined ? '' : ` after ${timeout} s`}.`,
      `Gladys réécrit la limite de courant ${amps} A toutes les ${seconds} s ; si elle s’arrête, la borne applique sa limite de repli${fallback === undefined ? '' : ` (${fallback} A)`}${timeout === undefined ? '' : ` après ${timeout} s`}.`,
    ),
  heartbeatSuspended: (reason) =>
    both(
      `Rewriting of the current limit suspended (${reason}): the charger applies its fallback limit at the end of its fallback timeout.`,
      `Réécriture de la limite de courant suspendue (${reason}) : la borne applique sa limite de repli à la fin de son délai de repli.`,
    ),
  fallbackActive: both(
    'The charger applies its fallback limit (no current limit written over Modbus within its timeout).',
    'La borne applique sa limite de repli (aucune limite de courant écrite en Modbus dans son délai).',
  ),
  stopHeld: (since) =>
    both(
      `A stop is not seen applied yet (for ${since.en}): checked and written again every 15 s.`,
      `Un arrêt n’est pas encore vu appliqué (depuis ${since.fr}) : vérifié et réécrit toutes les 15 s.`,
    ),
  stopRefusedNote: both(
    'The charger refused the stop over Modbus (charger under OCPP control?): stop it in the NexBlue app or through OCPP.',
    'La borne a refusé l’arrêt en Modbus (borne pilotée par OCPP ?) : arrêtez-la dans l’app NexBlue ou par OCPP.',
  ),
  indexHeld: (held) =>
    both(
      `The energy meter ${held.direction === 'down' ? 'dropped' : 'jumped'} from ${kwh(held.from)} to ${kwh(held.to)}: held back, "Accept the held index" takes it.`,
      `Le compteur d’énergie a ${held.direction === 'down' ? 'baissé' : 'sauté'} de ${kwh(held.from)} à ${kwh(held.to)} : retenu, « Accepter l’index retenu » le prend.`,
    ),
  accept: {
    nothing: both('No index is held back.', 'Aucun index n’est retenu.'),
    confirm: (held) => {
      const list = held.map((h) => `${kwh(h.from)} → ${kwh(h.to)}`).join(', ');
      return both(
        `Held back: ${list}. Click again within 5 minutes (after 3 s) to accept it.`,
        `Retenu : ${list}. Cliquez à nouveau dans les 5 minutes (après 3 s) pour l’accepter.`,
      );
    },
    done: (accepted, skipped) =>
      accepted.length > 0
        ? both('Index accepted.', 'Index accepté.')
        : both(
            `Not accepted: the value held changed since the first click (${skipped.length}).`,
            `Non accepté : la valeur retenue a changé depuis le premier clic (${skipped.length}).`,
          ),
  },
};

export const ERRORS = {
  readOnly: both('This feature is read only.', 'Cette fonction est en lecture seule.'),
  noHost: T.noHost,
  badValue: both('Unexpected value.', 'Valeur inattendue.'),
  badNumber: both(
    'The current must be a whole number of amperes.',
    'Le courant doit être un nombre entier d’ampères.',
  ),
  outOfBounds: (min, max) =>
    both(
      `The charging current must be from ${min} A to ${max} A.`,
      `Le courant de charge doit être compris entre ${min} A et ${max} A.`,
    ),
  disabled: both(
    'Starting the charge and setting the current are disabled: enable "Allow start and current" in the configuration.',
    'Le démarrage de la charge et le réglage du courant sont désactivés : activez « Autoriser le démarrage et le courant » dans la configuration.',
  ),
  stopRunning: both(
    'A stop is being sent: try again in a few seconds.',
    'Un arrêt est en cours d’envoi : réessayez dans quelques secondes.',
  ),
  busy: both('Too many commands waiting.', 'Trop de commandes en attente.'),
  queued: both(
    'Still waiting for its turn on the charger: it goes within 15 s or not at all.',
    'Toujours en attente de son tour sur la borne : part dans les 15 s ou pas du tout.',
  ),
  sentUnconfirmed: (reason) =>
    both(
      `Sent, without confirmation (${reason}): the next reads will show it.`,
      `Envoyée, sans confirmation (${reason}) : les prochaines lectures le montreront.`,
    ),
  noAnswerYet: both('no answer yet', 'pas encore de réponse'),
  tooSlow: both(
    'The charger answered too slowly: nothing sent.',
    'La borne a répondu trop lentement : rien envoyé.',
  ),
  protectMeanwhile: both(
    'A stop was clicked meanwhile: nothing sent.',
    'Un arrêt a été demandé entre-temps : rien envoyé.',
  ),
  configChanged: both(
    'The configuration changed meanwhile: nothing sent.',
    'La configuration a changé entre-temps : rien envoyé.',
  ),
  notSent: (reason) => both(`Nothing sent (${reason}).`, `Rien envoyé (${reason}).`),
  refused: (reason) =>
    both(
      `Refused by the charger (${reason}; under OCPP control the charger refuses start and stop over Modbus).`,
      `Refusée par la borne (${reason} ; pilotée par OCPP, la borne refuse le démarrage et l’arrêt en Modbus).`,
    ),
  unknownState: (reason) =>
    both(
      `The state of the charger could not be read (${reason}): nothing sent.`,
      `L’état de la borne n’a pas pu être lu (${reason}) : rien envoyé.`,
    ),
  unknownIdentity: both(
    'The serial number of the charger could not be read: nothing sent.',
    'Le numéro de série de la borne n’a pas pu être lu : rien envoyé.',
  ),
  otherDevice: both(
    'Another charger answers at this address: nothing sent.',
    'Une autre borne répond à cette adresse : rien envoyé.',
  ),
  unknownValue: both(
    'A value needed to decide could not be read: nothing sent.',
    'Une valeur nécessaire n’a pas pu être lue : rien envoyé.',
  ),
  noOrder: both(
    'The order of the 32-bit values of the charger is not known yet (its date is not set): nothing sent.',
    'L’ordre des valeurs 32 bits de la borne n’est pas encore connu (sa date n’est pas réglée) : rien envoyé.',
  ),
  orderUnsure: both(
    'The order of the 32-bit values was not confirmed by the date of the charger in this read (its date is not set): nothing sent.',
    'L’ordre des valeurs 32 bits n’a pas été confirmé par la date de la borne dans cette lecture (sa date n’est pas réglée) : rien envoyé.',
  ),
  unknownMaximum: both(
    'The maximum current of the charger (Max Charging Current) is unknown or under 6 A: nothing sent.',
    'Le courant maximal de la borne (Max Charging Current) est inconnu ou sous 6 A : rien envoyé.',
  ),
  readBackDiffers: both(
    'the value read back is not the one asked',
    'la valeur relue n’est pas celle demandée',
  ),
  stopPending: both(
    'The stop could not leave yet (charger unreachable): kept and tried again every 15 s.',
    'L’arrêt n’a pas encore pu partir (borne injoignable) : gardé et réessayé toutes les 15 s.',
  ),
  stopRefused: (reason) =>
    both(
      `The charger refused the stop (${reason}; under OCPP control it refuses it over Modbus): tried again every 15 s.`,
      `La borne a refusé l’arrêt (${reason} ; pilotée par OCPP, elle le refuse en Modbus) : réessayé toutes les 15 s.`,
    ),
};
