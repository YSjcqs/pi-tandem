const fs = require("fs");
const path = require("path");
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (p.endsWith(".js")) {
      const src = fs.readFileSync(p, "utf8");
      const out = src
        .replace(/(from\s+["'][^"']*)\.ts(["'])/g, "$1.js$2")
        .replace(/(import\(["'][^"']*)\.ts(["']\))/g, "$1.js$2");
      if (out !== src) fs.writeFileSync(p, out);
    }
  }
}
walk("dist");
