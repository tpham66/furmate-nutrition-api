const regions = [
  {
    name: "CONUS",
    west: -125, south: 24,
    east: -66, north: 50, step: 3,
  },
  {
    name: "ALASKA_W",
    west: -180, south: 50,
    east: -129, north: 72, step: 4,
  },
  {
    name: "ALASKA_E",
    west: 170, south: 50,
    east: 180, north: 56, step: 2,
  },
  {
    name: "HAWAII",
    west: -161, south: 18,
    east: -154, north: 23, step: 1,
  },
];

console.log("-- U.S. veterinary discovery cells");

let rows = [];
let total = 0;

for (const region of regions) {
  let y = 0;

  for (
    let south = region.south;
    south < region.north;
    south += region.step, y++
  ) {
    let x = 0;

    for (
      let west = region.west;
      west < region.east;
      west += region.step, x++
    ) {
      const east = Math.min(
        west + region.step, region.east
      );

      const north = Math.min(
        south + region.step, region.north
      );

      rows.push(
        `('${region.name}:${x}:${y}',` +
        `'${region.name}',` +
        `${west},${south},${east},${north},0,'pending')`
      );

      total++;

      if (rows.length === 40) {
        writeRows(rows);
        rows = [];
      }
    }
  }
}

if (rows.length) writeRows(rows);

console.error(`Generated ${total} geographic cells`);

function writeRows(values) {
  console.log(
    "INSERT OR IGNORE INTO us_vet_cells " +
    "(id,region,west,south,east,north,depth,status) VALUES\n" +
    values.join(",\n") + ";"
  );
}
