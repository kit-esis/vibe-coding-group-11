const express = require("express");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const POI_FILE = path.join(DATA_DIR, "pois.json");

app.set("view engine", "ejs");
app.use(express.json({ limit: "100kb" }));

let writeQueue = Promise.resolve();

async function readPois() {
  try {
    const content = await fs.readFile(POI_FILE, "utf8");
    const pois = JSON.parse(content);
    return Array.isArray(pois) ? pois : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function savePois(pois) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temporaryFile = POI_FILE + ".tmp";
  await fs.writeFile(temporaryFile, JSON.stringify(pois, null, 2) + "\n", "utf8");
  await fs.rename(temporaryFile, POI_FILE);
}

function updatePois(mutator) {
  const operation = writeQueue.then(async () => {
    const pois = await readPois();
    const result = await mutator(pois);
    if (result && result.save) await savePois(pois);
    return result ? result.value : undefined;
  });
  // Keep the queue usable after a failed operation; the caller still receives the error.
  writeQueue = operation.catch(() => {});
  return operation;
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function validatePoi(body) {
  const title = cleanText(body.title, 100);
  const description = cleanText(body.description, 2000);
  const address = cleanText(body.address, 300);
  const author = cleanText(body.author, 80);
  const lat = Number(body.lat);
  const lng = Number(body.lng);

  if (!title || !address || !author) {
    return { error: "Bitte Titel, Adresse und Autor:in ausfüllen." };
  }
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
      !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return { error: "Die ausgewählte Kartenposition ist ungültig." };
  }

  return {
    poi: { title, description, address, author, lat, lng }
  };
}

app.get("/", (req, res) => {
  res.render("index", { title: "Stadtapp" });
});

app.get("/api/pois", async (req, res) => {
  try {
    res.json(await readPois());
  } catch (error) {
    console.error("POIs konnten nicht gelesen werden:", error);
    res.status(500).json({ error: "Die POIs konnten nicht geladen werden." });
  }
});

// Reverse-Geocoding über Nominatim. Die Adresse bleibt im Formular editierbar.
let lastReverseRequest = 0;

app.get("/api/reverse", async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 ||
      !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return res.status(400).json({ error: "Ungültige Koordinaten." });
  }

  try {
    // Respect the public Nominatim service policy: at most one request per second.
    const wait = Math.max(0, 1100 - (Date.now() - lastReverseRequest));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastReverseRequest = Date.now();

    const url = new URL("https://nominatim.openstreetmap.org/reverse");
    url.search = new URLSearchParams({
      format: "jsonv2",
      lat: String(lat),
      lon: String(lng),
      zoom: "18",
      addressdetails: "1"
    }).toString();

    const response = await fetch(url, {
      headers: {
        "User-Agent": "KarlsruheStadtApp/1.0 (POI reverse geocoding)",
        "Accept-Language": "de"
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Nominatim antwortete mit " + response.status);
    const data = await response.json();
    res.json({ address: data.display_name || "" });
  } catch (error) {
    console.error("Reverse-Geocoding fehlgeschlagen:", error.message);
    res.status(502).json({ error: "Die Adresse konnte nicht automatisch ermittelt werden." });
  }
});

app.post("/api/pois", async (req, res) => {
  const validated = validatePoi(req.body || {});
  if (validated.error) return res.status(400).json({ error: validated.error });

  try {
    const poi = await updatePois(async (pois) => {
      const now = new Date().toISOString();
      const created = {
        id: crypto.randomUUID(),
        ...validated.poi,
        createdAt: now,
        updatedAt: now
      };
      pois.push(created);
      return { save: true, value: created };
    });
    res.status(201).json(poi);
  } catch (error) {
    console.error("POI konnte nicht gespeichert werden:", error);
    res.status(500).json({ error: "Der POI konnte nicht gespeichert werden." });
  }
});

app.put("/api/pois/:id", async (req, res) => {
  const validated = validatePoi(req.body || {});
  if (validated.error) return res.status(400).json({ error: validated.error });

  try {
    const result = await updatePois(async (pois) => {
      const index = pois.findIndex((poi) => poi.id === req.params.id);
      if (index === -1) return { save: false, value: null };
      pois[index] = {
        ...pois[index],
        ...validated.poi,
        updatedAt: new Date().toISOString()
      };
      return { save: true, value: pois[index] };
    });
    if (!result) return res.status(404).json({ error: "POI nicht gefunden." });
    res.json(result);
  } catch (error) {
    console.error("POI konnte nicht aktualisiert werden:", error);
    res.status(500).json({ error: "Der POI konnte nicht aktualisiert werden." });
  }
});

app.delete("/api/pois/:id", async (req, res) => {
  try {
    const deleted = await updatePois(async (pois) => {
      const remaining = pois.filter((poi) => poi.id !== req.params.id);
      if (remaining.length === pois.length) return { save: false, value: false };
      pois.splice(0, pois.length, ...remaining);
      return { save: true, value: true };
    });
    if (!deleted) return res.status(404).json({ error: "POI nicht gefunden." });
    res.status(204).end();
  } catch (error) {
    console.error("POI konnte nicht gelöscht werden:", error);
    res.status(500).json({ error: "Der POI konnte nicht gelöscht werden." });
  }
});

async function startServer() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(POI_FILE);
  } catch (error) {
    if (error.code === "ENOENT") await savePois([]);
    else throw error;
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log("Server läuft auf Port " + PORT + "; POI-Datei: " + POI_FILE);
  });
}

startServer().catch((error) => {
  console.error("Server konnte nicht gestartet werden:", error);
  process.exitCode = 1;
});
