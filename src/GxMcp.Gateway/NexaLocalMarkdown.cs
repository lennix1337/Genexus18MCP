using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace GxMcp.Gateway
{
    internal static class NexaLocalMarkdown
    {
        internal const int MaxFileBytes = 1024 * 1024;
        internal const int MaxSnapshotBytes = 8 * MaxFileBytes;
        private const int MaxReferenceEntries = 2_048;
        private const int MaxReferencePathBytes = 512 * 1024;
        private const string DevicePrefix = @"\\?\";
        private static readonly UTF8Encoding StrictUtf8 = new(false, true);

        internal static string? ResolveLocalDirectory(string candidate)
        {
            // Reject UNC, device paths and mapped drives before canonicalization can touch the filesystem.
            if (!Path.IsPathFullyQualified(candidate) || candidate.Contains('\0'))
                return null;
            string? root = Path.GetPathRoot(candidate);
            if (root?.Length != 3 || new DriveInfo(root).DriveType is not (DriveType.Fixed or DriveType.Removable or DriveType.Ram))
                return null;

            // .NET path helpers can expand names containing '~'. Use lexical Win32 normalization instead.
            var fullPath = new StringBuilder(candidate.Length + 1);
            uint length = GetFullPathName(candidate, (uint)fullPath.Capacity, fullPath, IntPtr.Zero);
            if (length == 0 || length >= fullPath.Capacity)
                return null;

            string folder = Path.TrimEndingDirectorySeparator(fullPath.ToString());
            return HasPlainAncestors(folder) ? ExpandLongPath(folder) : null;
        }

        private static bool HasPlainAncestors(string folder)
        {
            // Check each component before visiting its children. The extended prefix keeps the attribute
            // probe from doing further path normalization, and an invalid attribute result fails this check.
            string path = DevicePrefix + folder[..3];
            if (!IsPlainDirectory(GetFileAttributes(path)))
                return false;
            foreach (string component in folder[3..].Split('\\', StringSplitOptions.RemoveEmptyEntries))
            {
                path = Path.Join(path, component);
                if (!IsPlainDirectory(GetFileAttributes(path)))
                    return false;
            }
            return true;
        }

        private static string? ExpandLongPath(string folder)
        {
            // GetFullPath does not expand all DOS aliases (e.g. an explicitly assigned name without '~').
            // Expand the checked directory, not the opened file's path: that must still match independently.
            string input = DevicePrefix + folder;
            var path = new StringBuilder(input.Length + 1);
            uint length = GetLongPathName(input, path, (uint)path.Capacity);
            if (length >= path.Capacity)
            {
                path = new StringBuilder((int)length);
                length = GetLongPathName(input, path, (uint)path.Capacity);
            }

            return length > DevicePrefix.Length && length < path.Capacity
                ? path.ToString(DevicePrefix.Length, (int)length - DevicePrefix.Length) : null;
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
            string expected = DevicePrefix + path;
            var finalPath = new StringBuilder(expected.Length + 1);
            uint length = GetFinalPathNameByHandle(handle, finalPath, (uint)finalPath.Capacity, 0);
            if (length != expected.Length || !string.Equals(expected, finalPath.ToString(), StringComparison.OrdinalIgnoreCase))
                throw new IOException("Nexa Markdown is not at the expected path.");

            // File.OpenRead shares reads only, so other handles cannot grow the file during this read.
            long size = file.Length;
            if (size > MaxFileBytes || size > remainingBytes)
                throw new IOException("Nexa Markdown exceeds the local snapshot size limit.");
            remainingBytes -= size;
            byte[] bytes = new byte[(int)size];
            file.ReadExactly(bytes);
            ReadOnlySpan<byte> text = bytes;
            if (text.StartsWith(Encoding.UTF8.Preamble))
                text = text[Encoding.UTF8.Preamble.Length..];
            return StrictUtf8.GetString(text);
        }

        internal static void LoadReferences(string folder, string prefix, Dictionary<string, string> resources, ref long remainingBytes)
        {
            string references = Path.Combine(folder, "references");
            FileAttributes attributes;
            try { attributes = File.GetAttributes(references); }
            catch (FileNotFoundException) { return; }
            catch (DirectoryNotFoundException) { return; }
            RequirePlainReferenceDirectory(attributes);

            // Visit directories individually so we can reject junctions before enumerating them.
            var pending = new Stack<(string Directory, string Prefix)>();
            int entriesRemaining = MaxReferenceEntries;
            int pathBytesRemaining = MaxReferencePathBytes;
            pending.Push((references, prefix));
            while (pending.TryPop(out var current))
            {
                RequirePlainReferenceDirectory(File.GetAttributes(current.Directory));
                foreach (string entry in Directory.EnumerateFileSystemEntries(current.Directory))
                {
                    string name = Path.GetFileName(entry);
                    string key = current.Prefix + Uri.EscapeDataString(name);
                    // Bound work and manifest metadata even when files contain no bytes.
                    if (--entriesRemaining < 0 || (pathBytesRemaining -= key.Length) < 0)
                        throw new IOException("Nexa references exceed the local tree size limit.");
                    if ((File.GetAttributes(entry) & FileAttributes.Directory) != 0)
                        pending.Push((entry, key + "/"));
                    else if (name.EndsWith(".md", StringComparison.OrdinalIgnoreCase))
                        resources.Add(key, Read(entry, ref remainingBytes));
                }
            }
        }

        private static void RequirePlainReferenceDirectory(FileAttributes attributes)
        {
            if (!IsPlainDirectory(attributes))
                throw new IOException("Nexa references must be a plain directory.");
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

        [DllImport("kernel32.dll", EntryPoint = "GetFullPathNameW", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetFullPathName(string path, uint capacity, StringBuilder fullPath, IntPtr filePart);

        [DllImport("kernel32.dll", EntryPoint = "GetFileAttributesW", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern FileAttributes GetFileAttributes(string path);

        [DllImport("kernel32.dll", EntryPoint = "GetLongPathNameW", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint capacity);

        [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint capacity, uint flags);
    }
}
