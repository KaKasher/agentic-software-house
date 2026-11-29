# File Metadata Catalog

Create a local file metadata catalog for a research team. Users select a directory to scan and browse indexed files by name, type, size, modification date and user-defined tags. A rescan should update changed files, mark missing files and retain their annotations; it should not duplicate entries for unchanged files. Let users search and filter the catalog, edit notes and export selected records to CSV. Report inaccessible files without stopping the entire scan.

Do not modify or move the indexed files. Make the treatment of symbolic links explicit and guard against directory cycles. Deliver a usable interface, persistent index, setup documentation and tests for renames or missing files, permission errors and repeated scans. Include a small sample directory for demonstration.
