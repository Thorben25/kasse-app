// Alle Änderungen an der Kasse. App und Server benutzen dieselbe Datei:
// die App zeigt eine Änderung sofort an, der Server wendet sie auf den aktuellen Stand an.
(function (api) {
  "use strict";

  function copy(x) { return JSON.parse(JSON.stringify(x)); }

  function empty() {
    return {
      version: 1, price: 1.5, people: [],
      period: { startedAt: new Date().toISOString(), vortrag: {}, drinks: {}, einkaufe: [] },
      history: [], activityLog: [], applied: []
    };
  }

  function calc(state, personId) {
    var verbraucht = (state.period.drinks[personId] || 0) * state.price;
    var vortrag = state.period.vortrag[personId] || 0;
    var einkaufe = state.period.einkaufe
      .filter(function (e) { return e.personId === personId; })
      .reduce(function (s, e) { return s + Number(e.amount || 0); }, 0);
    var guthaben = Math.round((vortrag + einkaufe - verbraucht) * 100) / 100;
    return { verbraucht: verbraucht, vortrag: vortrag, einkaufe: einkaufe, guthaben: guthaben, zuZahlen: guthaben < 0 ? -guthaben : 0 };
  }

  function fail(message, status) { var e = new Error(message); e.status = status || 400; throw e; }

  function has(state, personId) {
    return state.people.some(function (p) { return p.id === personId; });
  }

  var HANDLERS = {
    drink: function (s, op) {
      if (!Number.isInteger(op.delta)) fail("Ungültige Anzahl.");
      if (has(s, op.personId)) s.period.drinks[op.personId] = Math.max(0, (s.period.drinks[op.personId] || 0) + op.delta);
    },
    setDrinks: function (s, op) {
      if (!Number.isInteger(op.value) || op.value < 0) fail("Ungültige Anzahl.");
      if (has(s, op.personId)) s.period.drinks[op.personId] = op.value;
    },
    addEinkauf: function (s, op) {
      var e = op.entry;
      if (!e || !e.id || !(e.amount > 0)) fail("Ungültiger Betrag.");
      if (has(s, e.personId) && !s.period.einkaufe.some(function (x) { return x.id === e.id; })) s.period.einkaufe.unshift(copy(e));
    },
    delEinkauf: function (s, op) {
      s.period.einkaufe = s.period.einkaufe.filter(function (e) { return e.id !== op.einkaufId; });
    },
    addPerson: function (s, op) {
      if (!op.personId || !op.name) fail("Name fehlt.");
      if (has(s, op.personId)) return;
      s.people.push({ id: op.personId, name: op.name });
      s.period.drinks[op.personId] = 0; s.period.vortrag[op.personId] = 0;
    },
    delPerson: function (s, op) {
      s.people = s.people.filter(function (p) { return p.id !== op.personId; });
      delete s.period.vortrag[op.personId]; delete s.period.drinks[op.personId];
      s.period.einkaufe = s.period.einkaufe.filter(function (e) { return e.personId !== op.personId; });
    },
    setPrice: function (s, op) {
      if (!(op.price > 0)) fail("Ungültiger Preis.");
      s.price = op.price;
    },
    close: function (s, op) {
      var rows = s.people.map(function (p) {
        var c = calc(s, p.id);
        return { name: p.name, vortrag: c.vortrag, einkaufe: c.einkaufe, verbraucht: c.verbraucht, guthaben: c.guthaben };
      });
      var entry = { id: op.entryId, label: op.label, closedAt: op.closedAt, price: s.price, rows: rows, undo: copy(s.period) };
      var carried = {}, drinks = {};
      s.people.forEach(function (p) { carried[p.id] = calc(s, p.id).guthaben; drinks[p.id] = 0; });
      s.history.forEach(function (h) { delete h.undo; });
      s.history.unshift(entry);
      s.period = { startedAt: op.closedAt, vortrag: carried, drinks: drinks, einkaufe: [] };
    },
    // Stellt die Periode von vor der letzten Abrechnung wieder her; seither Erfasstes bleibt erhalten.
    revert: function (s, op) {
      var last = s.history[0];
      if (!last || last.id !== op.entryId || !last.undo || s.period.startedAt !== last.closedAt) {
        fail("Diese Abrechnung kann nicht mehr zurückgenommen werden.", 409);
      }
      var restored = last.undo, current = s.period;
      Object.keys(current.drinks).forEach(function (id) {
        restored.drinks[id] = (restored.drinks[id] || 0) + current.drinks[id];
      });
      restored.einkaufe = current.einkaufe.concat(restored.einkaufe);
      s.period = restored;
      s.history.shift();
    },
    reset: function (s) {
      s.history = []; s.activityLog = [];
      s.period = empty().period;
      s.people.forEach(function (p) { s.period.drinks[p.id] = 0; s.period.vortrag[p.id] = 0; });
    },
    import: function (s, op) {
      var d = op.data;
      if (!d || !Array.isArray(d.people) || !d.period || !d.period.drinks || !d.period.vortrag || !Array.isArray(d.period.einkaufe) || !Array.isArray(d.history)) {
        fail("Das ist keine gültige Sicherung.");
      }
      s.price = d.price; s.people = copy(d.people); s.period = copy(d.period); s.history = copy(d.history);
      s.activityLog = copy(d.activityLog || []);
    }
  };

  // Ändert state direkt. Jede Änderung hat eine id und wirkt nur einmal,
  // auch wenn sie nach einem Verbindungsabbruch erneut gesendet wird.
  function applyOp(state, op) {
    if (!op || !op.id || !HANDLERS.hasOwnProperty(op.type)) fail("Unbekannte Änderung. Bitte App neu öffnen.");
    if (!Array.isArray(state.applied)) state.applied = [];
    if (state.applied.indexOf(op.id) !== -1) return false;
    HANDLERS[op.type](state, op);
    if (op.log) {
      if (!Array.isArray(state.activityLog)) state.activityLog = [];
      var line = { id: op.id, text: String(op.log), ts: op.ts };
      if (op.by) line.by = String(op.by);
      state.activityLog.unshift(line);
      state.activityLog = state.activityLog.slice(0, 50);
    }
    state.applied.push(op.id);
    state.applied = state.applied.slice(-300);
    return true;
  }

  api.empty = empty;
  api.calc = calc;
  api.applyOp = applyOp;
})(typeof module === "object" && module.exports ? module.exports : (window.KasseOps = {}));
