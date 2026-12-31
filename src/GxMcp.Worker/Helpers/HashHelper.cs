using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace GxMcp.Worker.Helpers
{
    /// <summary>
    /// Shared one-shot SHA-256 hex digest helpers for <c>net48</c> worker code.
    ///
    /// <para>Because <c>GxMcp.Worker</c> targets .NET Framework 4.8,
    /// <c>SHA256.HashData</c> and <c>Convert.ToHexString</c> are unavailable.
    /// Centralizing one-shot hashing and hex formatting here keeps casing,
    /// truncation, and null-handling semantics uniform across the worker.</para>
    /// </summary>
    internal static class HashHelper
    {
        private const string LowerHexAlphabet = "0123456789abcdef";
        private const string UpperHexAlphabet = "0123456789ABCDEF";

        // ----------------------------------------------------------- lowercase hex

        /// <summary>
        /// Lowercase 64-character hex SHA-256 of a UTF-8 string, or <c>null</c> when
        /// <paramref name="value"/> is <c>null</c>.
        /// </summary>
        internal static string Sha256Hex(string value)
        {
            if (value == null) return null;
            return Sha256Hex(Encoding.UTF8.GetBytes(value));
        }

        /// <summary>
        /// Lowercase 64-character hex SHA-256 of a UTF-8 string, folding <c>null</c>
        /// into <see cref="string.Empty"/>.
        /// </summary>
        internal static string Sha256OrEmpty(string value) => Sha256Hex(value ?? string.Empty);

        /// <summary>
        /// Lowercase 64-character hex SHA-256 of <paramref name="bytes"/> (treating
        /// <c>null</c> as an empty byte array).
        /// </summary>
        internal static string Sha256Hex(byte[] bytes)
        {
            using (var sha = SHA256.Create())
            {
                return FormatHex(sha.ComputeHash(bytes ?? Array.Empty<byte>()), upperCase: false);
            }
        }

        /// <summary>
        /// Lowercase 64-character hex SHA-256 of <paramref name="stream"/>.
        /// </summary>
        internal static string Sha256Hex(Stream stream)
        {
            if (stream == null) throw new ArgumentNullException(nameof(stream));
            using (var sha = SHA256.Create())
            {
                return FormatHex(sha.ComputeHash(stream), upperCase: false);
            }
        }

        /// <summary>
        /// Lowercase 64-character hex SHA-256 of the file at <paramref name="path"/>.
        /// </summary>
        internal static string Sha256HexFile(string path)
        {
            if (path == null) throw new ArgumentNullException(nameof(path));
            using (var stream = File.OpenRead(path))
            {
                return Sha256Hex(stream);
            }
        }

        // ----------------------------------------------------------- uppercase hex

        /// <summary>
        /// Uppercase hex SHA-256 of a UTF-8 string, optionally truncated to
        /// <paramref name="maxLength"/> characters, or <c>null</c> when
        /// <paramref name="value"/> is <c>null</c>.
        /// </summary>
        internal static string Sha256HexUpper(string value, int? maxLength = null)
        {
            if (value == null) return null;
            return Sha256HexUpper(Encoding.UTF8.GetBytes(value), maxLength);
        }

        /// <summary>
        /// Uppercase hex SHA-256 of <paramref name="bytes"/> (treating <c>null</c> as
        /// an empty byte array), optionally truncated to <paramref name="maxLength"/>
        /// characters.
        /// </summary>
        internal static string Sha256HexUpper(byte[] bytes, int? maxLength = null)
        {
            using (var sha = SHA256.Create())
            {
                return FormatHex(sha.ComputeHash(bytes ?? Array.Empty<byte>()), upperCase: true, maxLength: maxLength);
            }
        }

        /// <summary>
        /// Uppercase hex SHA-256 of <paramref name="stream"/>, optionally truncated
        /// to <paramref name="maxLength"/> characters.
        /// </summary>
        internal static string Sha256HexUpper(Stream stream, int? maxLength = null)
        {
            if (stream == null) throw new ArgumentNullException(nameof(stream));
            using (var sha = SHA256.Create())
            {
                return FormatHex(sha.ComputeHash(stream), upperCase: true, maxLength: maxLength);
            }
        }

        /// <summary>
        /// Uppercase hex SHA-256 of the file at <paramref name="path"/>, optionally
        /// truncated to <paramref name="maxLength"/> characters.
        /// </summary>
        internal static string Sha256HexUpperFile(string path, int? maxLength = null)
        {
            if (path == null) throw new ArgumentNullException(nameof(path));
            using (var stream = File.OpenRead(path))
            {
                return Sha256HexUpper(stream, maxLength);
            }
        }

        // ------------------------------------------------------------- hex format

        internal static string FormatHex(byte[] bytes, bool upperCase, int? maxLength = null)
        {
            if (bytes == null) throw new ArgumentNullException(nameof(bytes));
            int fullLength = bytes.Length * 2;
            int targetLength = maxLength ?? fullLength;
            if (targetLength < 0 || targetLength > fullLength)
                throw new ArgumentOutOfRangeException(nameof(maxLength));
            if (targetLength == 0) return string.Empty;

            string alphabet = upperCase ? UpperHexAlphabet : LowerHexAlphabet;
            var chars = new char[targetLength];
            int pos = 0;
            for (int i = 0; i < bytes.Length && pos < targetLength; i++)
            {
                byte b = bytes[i];
                chars[pos++] = alphabet[b >> 4];
                if (pos < targetLength)
                    chars[pos++] = alphabet[b & 0x0F];
            }
            return new string(chars);
        }
    }
}
