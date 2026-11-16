// node/tests/unit/common/services/filesrvc.test.ts
import { describe, it, expect } from '../../../../helper';

import {
    fileSvc,
    writeJsonToFile,
    readJsonFromFile,
    writeTextToFile,
    readTextFromFile,
    fileExists,
    ensureDir,
    deleteFile
} from '../../../../../node/src/common/services/filesrvc';

describe('filesrvc', () => {
    it('fileSvc singleton exists', () => {
        expect(fileSvc).toBeDefined();
    });

    it('writeJsonToFile throws when filePath is missing', async () => {
        await expect(writeJsonToFile('', { test: true })).rejects.toThrow('filePath and data are required');
    });

    it('writeJsonToFile throws when data is missing', async () => {
        await expect(writeJsonToFile('/tmp/test.json', null as any)).rejects.toThrow('filePath and data are required');
    });

    it('readJsonFromFile throws when filePath is missing', async () => {
        await expect(readJsonFromFile('')).rejects.toThrow('filePath and data are required');
    });

    it('writeTextToFile throws when filePath is missing', async () => {
        await expect(writeTextToFile('', 'content')).rejects.toThrow('filePath and data are required');
    });

    it('writeTextToFile throws when content is missing', async () => {
        await expect(writeTextToFile('/tmp/test.txt', '')).rejects.toThrow('filePath and data are required');
    });

    it('readTextFromFile throws when filePath is missing', async () => {
        await expect(readTextFromFile('')).rejects.toThrow('filePath and data are required');
    });

    it('fileExists throws when filePath is missing', async () => {
        await expect(fileExists('')).rejects.toThrow('filePath and data are required');
    });

    it('ensureDir throws when dirPath is missing', async () => {
        await expect(ensureDir('')).rejects.toThrow('filePath and data are required');
    });

    it('deleteFile throws when filePath is missing', async () => {
        await expect(deleteFile('')).rejects.toThrow('filePath and data are required');
    });

    it('fileSvc.getDir throws when filePath is missing', () => {
        expect(() => fileSvc.getDir('')).toThrow('filePath and data are required');
    });

    it('fileSvc.getDir returns directory path', () => {
        const result = fileSvc.getDir('/some/path/file.txt');
        expect(result).toBe('/some/path');
    });

    it('fileSvc.joinPath joins path segments', () => {
        const result = fileSvc.joinPath('some', 'path', 'file.txt');
        expect(result).toContain('file.txt');
    });
});
