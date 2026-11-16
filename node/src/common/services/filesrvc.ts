/**
 * File Service - Singleton service for file operations
 * Provides centralized file reading and writing functionality
 */

import * as fs from 'fs/promises';
import * as path from 'path';

class FileService {
    private static instance: FileService;

    private constructor() {
        // Private constructor for singleton
    }

    /**
     * Get the singleton instance
     */
    static getInstance(): FileService {
        if (!FileService.instance) {
            FileService.instance = new FileService();
        }
        return FileService.instance;
    }

    /**
     * Write JSON data to a file
     * @param filePath - Path to the file
     * @param data - Data to write (will be JSON stringified)
     * @param pretty - Whether to pretty-print the JSON (default: true)
     */
    async writeJsonToFile(filePath: string, data: any, pretty: boolean = true): Promise<void> {
        if (!filePath || !data) {
            throw new Error('filePath and data are required');
        }
        const jsonStr = pretty
            ? JSON.stringify(data, null, 2)
            : JSON.stringify(data);

        await fs.writeFile(filePath, jsonStr, 'utf-8');
    }

    /**
     * Read JSON data from a file
     * @param filePath - Path to the file
     * @returns Parsed JSON data
     */
    async readJsonFromFile(filePath: string): Promise<any> {
        if (!filePath) {
            throw new Error('filePath and data are required');
        }
        const content = await fs.readFile(filePath, 'utf-8');
        return JSON.parse(content);        
    }

    /**
     * Write text to a file
     * @param filePath - Path to the file
     * @param content - Text content to write
     */
    async writeTextToFile(filePath: string, content: string): Promise<void> {
        if (!filePath || !content) {
            throw new Error('filePath and data are required');
        }
        await fs.writeFile(filePath, content, 'utf-8');  
    }

    /**
     * Read text from a file
     * @param filePath - Path to the file
     * @returns File content as string
     */
    async readTextFromFile(filePath: string): Promise<string> {
        if (!filePath) {
            throw new Error('filePath and data are required');
        }
        return await fs.readFile(filePath, 'utf-8');
    }

    /**
     * Check if a file exists
     * @param filePath - Path to the file
     * @returns True if file exists
     */
    async fileExists(filePath: string): Promise<boolean> {
        if (!filePath) {
            throw new Error('filePath and data are required');
        }
        try { 
            await fs.access(filePath);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Create directory if it doesn't exist
     * @param dirPath - Path to the directory
     */
    async ensureDir(dirPath: string): Promise<void> {
        if (!dirPath) {
            throw new Error('filePath and data are required');
        }  
        await fs.mkdir(dirPath, { recursive: true });        
    }

    /**
     * Get the directory path from a file path
     * @param filePath - Path to the file
     * @returns Directory path
     */
    getDir(filePath: string): string {
        if (!filePath) {
            throw new Error('filePath and data are required');
        }
        return path.dirname(filePath);
    }

    /**
     * Join path segments
     * @param segments - Path segments to join
     * @returns Joined path
     */
    joinPath(...segments: string[]): string {
        return path.join(...segments);
    }

    /**
     * Delete a file
     * @param filePath - Path to the file to delete
     */
    async deleteFile(filePath: string): Promise<void> {
        if (!filePath) {
            throw new Error('filePath and data are required');
        }
        await fs.unlink(filePath);  
    }
}

// Export singleton instance
export const fileSvc = FileService.getInstance();

// Also export commonly used methods directly
export const writeJsonToFile = (filePath: string, data: any, pretty?: boolean) =>
    fileSvc.writeJsonToFile(filePath, data, pretty);

export const readJsonFromFile = (filePath: string) =>
    fileSvc.readJsonFromFile(filePath);

export const writeTextToFile = (filePath: string, content: string) =>
    fileSvc.writeTextToFile(filePath, content);

export const readTextFromFile = (filePath: string) =>
    fileSvc.readTextFromFile(filePath);

export const fileExists = (filePath: string) =>
    fileSvc.fileExists(filePath);

export const ensureDir = (dirPath: string) =>
    fileSvc.ensureDir(dirPath);

export const deleteFile = (filePath: string) =>
    fileSvc.deleteFile(filePath);