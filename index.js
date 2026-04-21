const fs = require("fs/promises");
const path = require("path");
const axios = require("axios");
const mysql = require("mysql2/promise");
const dotenv = require("dotenv");
const similarityString = require("similarity-string");

dotenv.config();

const STATION_UNDEFINED = "tak terdefinisi";
const SIMILARITY_THRESHOLD = 0.65;
const SELECT_QUERY = `
SELECT
  e.equipment_number,
  e.equipment_description,
  p.name AS pks_name,
  CONCAT('https://cmms.ptpn4.co.id/storage/', ei.filepath) AS images_url,
  s.description AS station_name
FROM equipment e
LEFT JOIN equipment_images ei ON e.equipment_number = ei.equipment_number
LEFT JOIN plants p ON p.id = e.plant_id
LEFT JOIN stations s ON s.id = e.station_id
WHERE ei.filepath IS NOT NULL
`;

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`ENV ${name} belum diisi.`);
  }
  return value;
}

function sanitizeName(value) {
  return String(value ?? "")
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/\.+$/g, "")
    .slice(0, 150);
}

function similarity(a, b) {
  if (!a || !b) return 0;

  try {
    if (typeof similarityString.compareTwoStrings === "function") {
      return similarityString.compareTwoStrings(a, b);
    }
    if (typeof similarityString.similarity === "function") {
      return similarityString.similarity(a, b);
    }
    if (typeof similarityString === "function") return similarityString(a, b);
  } catch {
    return safeDiceSimilarity(a, b);
  }

  return safeDiceSimilarity(a, b);
}

function safeDiceSimilarity(a, b) {
  const left = String(a).toLowerCase();
  const right = String(b).toLowerCase();
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;

  const toBigrams = (text) => {
    const map = new Map();
    for (let i = 0; i < text.length - 1; i += 1) {
      const bigram = text.slice(i, i + 2);
      map.set(bigram, (map.get(bigram) ?? 0) + 1);
    }
    return map;
  };

  const leftBigrams = toBigrams(left);
  const rightBigrams = toBigrams(right);

  let intersection = 0;
  for (const [bigram, count] of leftBigrams.entries()) {
    const rightCount = rightBigrams.get(bigram) ?? 0;
    intersection += Math.min(count, rightCount);
  }

  return (2 * intersection) / (left.length - 1 + (right.length - 1));
}

async function fetchRowsFromDatabase() {
  const databasePort = Number(process.env.DATABASE_PORT || 3306);
  if (Number.isNaN(databasePort)) {
    throw new Error("ENV DATABASE_PORT harus angka.");
  }

  const connection = await mysql.createConnection({
    host: requiredEnv("DATABASE_HOST"),
    port: databasePort,
    user: requiredEnv("DATABASE_USER"),
    password: requiredEnv("DATABASE_PASSWORD"),
    database: requiredEnv("DATABASE_NAME"),
  });

  try {
    const [rows] = await connection.execute(SELECT_QUERY);
    return rows;
  } finally {
    await connection.end();
  }
}

function buildGroupedData(rows) {
  const stationMap = new Map();
  for (const row of rows) {
    const stationName = row.station_name ?? STATION_UNDEFINED;
    if (!stationMap.has(stationName)) stationMap.set(stationName, []);
    stationMap.get(stationName).push(row);
  }

  const grouped = {};
  const tableRows = [];

  for (const [stationName, items] of stationMap.entries()) {
    const level2Groups = [];
    grouped[stationName] = {};

    for (const item of items) {
      const desc = String(item.equipment_description ?? "").trim();
      let selectedGroup = null;
      let maxScore = -1;

      for (const group of level2Groups) {
        const score = similarity(desc.toLowerCase(), group.representative);
        if (score > maxScore) {
          maxScore = score;
          selectedGroup = group;
        }
      }

      if (!selectedGroup || maxScore < SIMILARITY_THRESHOLD) {
        const groupName = desc || "tanpa deskripsi";
        selectedGroup = {
          name: groupName,
          representative: groupName.toLowerCase(),
          items: [],
        };
        level2Groups.push(selectedGroup);
      }

      selectedGroup.items.push(item);
    }

    for (const group of level2Groups) {
      grouped[stationName][group.name] = group.items;

      for (const item of group.items) {
        tableRows.push({
          equipment_number: item.equipment_number ?? "",
          equipment_description: item.equipment_description ?? "",
          "plant[name]": item.pks_name ?? "",
          "images[url]": item.images_url ?? "",
          station: item.station_name ?? null,
          group_level_2_name: group.name,
        });
      }
    }
  }

  return { grouped, tableRows };
}

async function saveImagesAndStructure(grouped) {
  const rootDir = path.join(process.cwd(), "images");
  await fs.mkdir(rootDir, { recursive: true });
  const structure = {};

  for (const [stationName, level2Map] of Object.entries(grouped)) {
    const stationDir = path.join(rootDir, sanitizeName(stationName));
    await fs.mkdir(stationDir, { recursive: true });
    structure[stationName] = {};

    for (const [groupName, items] of Object.entries(level2Map)) {
      const groupDir = path.join(stationDir, sanitizeName(groupName));
      await fs.mkdir(groupDir, { recursive: true });
      structure[stationName][groupName] = [];

      for (const item of items) {
        if (!item.images_url) continue;

        const fileName = `${sanitizeName(item.equipment_number || "unknown")}_${sanitizeName(item.equipment_description || "tanpa_deskripsi")}_${sanitizeName(item.pks_name || "tanpa_plant")}.webp`;
        const filePath = path.join(groupDir, fileName);

        try {
          const response = await axios.get(item.images_url, {
            responseType: "arraybuffer",
            timeout: 30000,
          });
          await fs.writeFile(filePath, Buffer.from(response.data));
        } catch (err) {
          console.warn(`Lewati gambar: ${item.images_url} (${err.message})`);
          continue;
        }

        structure[stationName][groupName].push({
          equipment_number: item.equipment_number ?? "",
          equipment_description: item.equipment_description ?? "",
          plant_name: item.pks_name ?? "",
          station: item.station_name ?? null,
          source_image_url: item.images_url,
          saved_file: path.relative(process.cwd(), filePath),
        });
      }
    }
  }

  await fs.writeFile(
    path.join(process.cwd(), "images-structure.json"),
    JSON.stringify(structure, null, 2),
    "utf8"
  );
}

async function main() {
  console.log("Mengambil data dari database...");
  const rows = await fetchRowsFromDatabase();
  console.log(`Total record didapat: ${rows.length}`);

  const { grouped, tableRows } = buildGroupedData(rows);
  await saveImagesAndStructure(grouped);

  console.log("\nTabel hasil:");
  console.table(tableRows);
  console.log("\nSelesai. Struktur tersimpan di images-structure.json");
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
