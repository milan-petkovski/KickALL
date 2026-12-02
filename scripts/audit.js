const { execSync } = require('child_process');
const path = require('path');

// npm 12 ugnježdeni poziv nasleđuje npm_config_allow_scripts iz korisničkog .npmrc što izaziva EALLOWSCRIPTS
const env = { ...process.env };
delete env.npm_config_allow_scripts;

const rootDir = path.join(__dirname, '..');
const targets = [
    { label: 'root', cwd: rootDir },
    { label: 'Bot', cwd: path.join(rootDir, 'Bot') }
];

let exitCode = 0;

for (const target of targets) {
    console.log(`\n[audit] Proveravam zavisnosti (${target.label})...`);
    try {
        execSync('npm audit --audit-level=high', { stdio: 'inherit', cwd: target.cwd, env });
    } catch (err) {
        exitCode = err.status || 1;
    }
}

process.exit(exitCode);
