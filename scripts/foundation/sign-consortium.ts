
import 'dotenv/config';
import * as fs from "fs";
import * as path from "path";
import { encodeDeterministicJSON } from 'streembit-bc-sdk';
import { sign, verify } from 'streembit-bc-sdk';

function readJsonFile(file: string): any {
    const scriptDir = __dirname;
    let configPath: string;

    // Check if the file parameter contains path separators (relative path)
    if (file.includes('/') || file.includes('\\')) {
        // It's a relative path from the script directory
        // Add .json extension if not already present
        const fileName = file.endsWith('.json') ? file : `${file}.json`;
        configPath = path.resolve(scriptDir, fileName);
    } else {
        // It's just a filename, use default jsons directory
        configPath = path.resolve(scriptDir, "..", "jsons", `${file}.json`);
    }

    if (!fs.existsSync(configPath)) {
        throw new Error(`Json file not found: ${configPath}`);
    }

    const json = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return json;
}

(async () => {
    try {

        // Get command-line arguments (skip first 2: node path and script path)
        const args = process.argv.slice(2);

        // First argument is the file path
        const filePath = args[0];

        if (!filePath) {
            console.error('Error: Please provide a file path');
            console.log('Usage: npx ts-node ./scripts/test.ts <file-path> <publickey> <provate-key-env>');
            process.exit(1);
        }

        const publicKey = args[1];
        if (!publicKey) {
            console.error('Error: Please provide a public key');
            console.log('Usage: npx ts-node ./scripts/test.ts <file-path> <publickey> <provate-key-env>');
            process.exit(1);
        }

        const privateKey = process.env[args[2]];  
        if (!privateKey || privateKey.length !== 64) {
            console.error('Error: Please provide a private key environemnt varaible with length 64');
            console.log('Usage: npx ts-node ./scripts/test.ts <file-path> <publickey> <provate-key-env>');
            process.exit(1);
        }

        const fileContent = readJsonFile(filePath);
        console.log("File content:", fileContent);

        const data = encodeDeterministicJSON(fileContent);
        const dataHex = Buffer.from(data).toString('hex');       

        // Sign the hash with the crypto service
        const signed = sign(dataHex, privateKey);
        const validsig = verify(dataHex, signed, publicKey);
        if (validsig) {
            console.log("Signature: ", signed);
        }
        else {
            throw new Error("Signature verification failed");   
        }
    }
    catch (error) {
        console.error("Error signing consortium:", error);
        process.exit(1);
    }
})();
