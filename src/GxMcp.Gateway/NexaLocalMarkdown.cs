using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace GxMcp.Gateway
{
    internal static class NexaLocalMarkdown
    {
        internal const int MaxFileBytes = 1024 * 1024;
        internal const int MaxSnapshotBytes = 8 * MaxFileBytes;
        private static readonly UTF8Encoding StrictUtf8 = new(false, true);

        internal static bool IsLocalDirectory(string folder)
        {
            // Reject UNC and device namespaces (including pipes), then mapped network drives.
            string? root = Path.GetPathRoot(folder);
            if (root?.Length != 3 || new DriveInfo(root).DriveType is not (DriveType.Fixed or DriveType.Removable or DriveType.Ram))
                return false;
            var parents = new Stack<DirectoryInfo>();
            for (DirectoryInfo? dir = new(folder); dir != null; dir = dir.Parent)
                parents.Push(dir);
            return parents.All(dir => IsPlainDirectory(File.GetAttributes(dir.FullName)));
        }

        private static bool IsPlainDirectory(FileAttributes attributes) =>
            (attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == FileAttributes.Directory;

        internal static string Read(string path, ref long remainingBytes)
        {
            const FileAttributes unsafeAttributes = FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device;
            if ((File.GetAttributes(path) & unsafeAttributes) != 0)
                throw new IOException("Nexa Markdown must be a plain file.");

            // Recheck the opened file before reading. Attribute checks alone do not cover link swaps or hard links.
            using var file = File.OpenRead(path);
            var handle = file.SafeFileHandle;
            if (!GetFileInformationByHandle(handle, out var info) || info.NumberOfLinks != 1 || (info.Attributes & unsafeAttributes) != 0)
                throw new IOException("Nexa Markdown must not be linked.");
            string expected = @"\\?\" + path;
            var finalPath = new StringBuilder(expected.Length + 1);
            uint length = GetFinalPathNameByHandle(handle, finalPath, (uint)finalPath.Capacity, 0);
            if (length != expected.Length || !string.Equals(expected, finalPath.ToString(), StringComparison.OrdinalIgnoreCase))
                throw new IOException("Nexa Markdown is not at the expected path.");

            // File.OpenRead shares reads only, so other handles cannot grow the file during this read.
            long size = file.Length;
            if (size > MaxFileBytes || size > remainingBytes)
                throw new IOException("Nexa Markdown exceeds the local snapshot size limit.");
            remainingBytes -= size;
            using var reader = new StreamReader(file, StrictUtf8);
            return reader.ReadToEnd();
        }

        internal static void LoadReferences(string folder, string prefix, Dictionary<string, string> resources, ref long remainingBytes)
        {
            string references = Path.Combine(folder, "references");
            FileAttributes attributes;
            try { attributes = File.GetAttributes(references); }
            catch (FileNotFoundException) { return; }
            catch (DirectoryNotFoundException) { return; }
            if (!IsPlainDirectory(attributes))
                throw new IOException("Nexa references must be a plain directory.");

            foreach (string file in Directory.EnumerateFileSystemEntries(references))
            {
                string name = Path.GetFileName(file);
                if (name.EndsWith(".md", StringComparison.OrdinalIgnoreCase) && !IsPlainDirectory(File.GetAttributes(file)))
                    resources.Add(prefix + Uri.EscapeDataString(name), Read(file, ref remainingBytes));
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct FileInformation
        {
            internal FileAttributes Attributes;
            private System.Runtime.InteropServices.ComTypes.FILETIME _created, _accessed, _written;
            private uint _volume, _sizeHigh, _sizeLow;
            internal uint NumberOfLinks;
            private uint _indexHigh, _indexLow;
        }

        [DllImport("kernel32.dll", ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);

        [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint capacity, uint flags);
    }
}
