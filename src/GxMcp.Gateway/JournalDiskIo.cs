using System;
using System.Collections.Concurrent;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace GxMcp.Gateway
{
    /// <summary>
    /// Dedicated background I/O worker for blocking filesystem calls
    /// (<see cref="FileStream.Flush(bool)"/>, <see cref="File.Replace(string, string, string?)"/>,
    /// <see cref="File.Move(string, string, bool)"/>, <see cref="Directory.GetFiles(string, string)"/>)
    /// so ASP.NET Core / ThreadPool request threads never block on disk syncs or directory globs.
    /// </summary>
    internal static class JournalDiskIo
    {
        internal const int DefaultLeaseRetryDelayMs = 20;
        private const int WorkerCount = 2;
        private static readonly BlockingCollection<Action> Queue = new BlockingCollection<Action>();
        private static readonly IMonotonicClock DefaultClock = new StopwatchMonotonicClock();

        static JournalDiskIo()
        {
            for (int i = 0; i < WorkerCount; i++)
            {
                var worker = new Thread(RunWorkerLoop)
                {
                    IsBackground = true,
                    Name = $"GxMcp.JournalIo-{i + 1}"
                };
                worker.Start();
            }
        }

        private static void RunWorkerLoop()
        {
            foreach (var workItem in Queue.GetConsumingEnumerable())
            {
                try
                {
                    workItem();
                }
                catch
                {
                    // Individual work items marshal exceptions to their TaskCompletionSource.
                }
            }
        }

        internal static Task RunAsync(Action action, CancellationToken cancellationToken = default)
        {
            if (cancellationToken.IsCancellationRequested)
                return Task.FromCanceled(cancellationToken);

            var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            Queue.Add(() =>
            {
                if (cancellationToken.IsCancellationRequested)
                {
                    tcs.TrySetCanceled(cancellationToken);
                    return;
                }
                try
                {
                    action();
                    tcs.TrySetResult();
                }
                catch (Exception ex)
                {
                    tcs.TrySetException(ex);
                }
            });
            return tcs.Task;
        }

        internal static Task<T> RunAsync<T>(Func<T> func, CancellationToken cancellationToken = default)
        {
            if (cancellationToken.IsCancellationRequested)
                return Task.FromCanceled<T>(cancellationToken);

            var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
            Queue.Add(() =>
            {
                if (cancellationToken.IsCancellationRequested)
                {
                    tcs.TrySetCanceled(cancellationToken);
                    return;
                }
                try
                {
                    tcs.TrySetResult(func());
                }
                catch (Exception ex)
                {
                    tcs.TrySetException(ex);
                }
            });
            return tcs.Task;
        }

        /// <summary>
        /// Reads the entire UTF-8 text of a file asynchronously using
        /// <see cref="FileOptions.Asynchronous"/>.
        /// </summary>
        internal static async Task<string> ReadAllTextAsync(string path, CancellationToken cancellationToken = default)
        {
            await using var stream = new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                4096,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
            using var reader = new StreamReader(stream);
            return await reader.ReadToEndAsync(cancellationToken).ConfigureAwait(false);
        }

        /// <summary>
        /// Writes bytes to a new temporary file using <see cref="FileOptions.Asynchronous"/>
        /// and <see cref="FileOptions.WriteThrough"/>, then offloads blocking
        /// <see cref="FileStream.Flush(bool)"/> and disposal to the dedicated background I/O worker.
        /// </summary>
        internal static async Task WriteAndSyncNewFileAsync(
            string path,
            byte[] bytes,
            CancellationToken cancellationToken = default)
        {
            var stream = new FileStream(
                path,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                4096,
                FileOptions.WriteThrough | FileOptions.Asynchronous);
            try
            {
                await stream.WriteAsync(bytes, cancellationToken).ConfigureAwait(false);
                await RunAsync(() =>
                {
                    try
                    {
                        stream.Flush(true);
                    }
                    finally
                    {
                        stream.Dispose();
                    }
                }, cancellationToken).ConfigureAwait(false);
                stream = null;
            }
            finally
            {
                if (stream != null)
                {
                    await stream.DisposeAsync().ConfigureAwait(false);
                }
            }
        }

        /// <summary>
        /// Acquires an exclusive cross-process <see cref="FileShare.None"/> lease on
        /// <c>{journalPath}.lock</c>, retrying on sharing violations until
        /// <paramref name="waitBudget"/> elapses on <paramref name="clock"/>.
        /// Throws <see cref="JournalLeaseBusyException"/> when the wait budget expires.
        /// </summary>
        internal static async Task<FileStream> AcquireLeaseAsync(
            string journalPath,
            TimeSpan waitBudget,
            CancellationToken cancellationToken = default,
            IMonotonicClock? clock = null,
            int retryDelayMs = DefaultLeaseRetryDelayMs)
        {
            if (string.IsNullOrWhiteSpace(journalPath))
                throw new ArgumentException("Journal path must not be blank.", nameof(journalPath));
            if (retryDelayMs < 0)
                throw new ArgumentOutOfRangeException(nameof(retryDelayMs));

            string? directory = Path.GetDirectoryName(Path.GetFullPath(journalPath));
            if (!string.IsNullOrWhiteSpace(directory)) Directory.CreateDirectory(directory);

            string lockPath = journalPath + ".lock";
            IMonotonicClock effectiveClock = clock ?? DefaultClock;
            var started = effectiveClock.Now;
            while (true)
            {
                cancellationToken.ThrowIfCancellationRequested();
                try
                {
                    // FileShare.None is what makes this cross-process: a second
                    // Gateway cannot hold the same lease file, so its
                    // read-modify-write cannot interleave with this one.
                    return new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
                }
                catch (IOException ex) when (IsSharingViolation(ex))
                {
                    if (effectiveClock.Now - started >= waitBudget)
                        throw new JournalLeaseBusyException();
                    await Task.Delay(retryDelayMs, cancellationToken).ConfigureAwait(false);
                }
            }
        }

        /// <summary>
        /// Atomically replaces <paramref name="destinationPath"/> with
        /// <paramref name="temporaryPath"/> on the dedicated background I/O worker.
        /// Uses <see cref="File.Move(string, string, bool)"/> with <c>overwrite: true</c>
        /// to avoid Windows <see cref="File.Replace(string, string, string?)"/> failures
        /// while preserving atomic same-volume rename semantics.
        /// </summary>
        internal static Task CommitTemporaryFileAsync(
            string temporaryPath,
            string destinationPath,
            CancellationToken cancellationToken = default)
            => RunAsync(() => File.Move(temporaryPath, destinationPath, overwrite: true), cancellationToken);

        /// <summary>
        /// Matches cross-process file lease contention: Windows ERROR_SHARING_VIOLATION (32)
        /// / ERROR_LOCK_VIOLATION (33) and non-Windows flock EAGAIN/EWOULDBLOCK (11 / 35).
        /// </summary>
        internal static bool IsSharingViolation(IOException ex)
            => (ex.HResult & 0xffff) is 32 or 33
                || (!OperatingSystem.IsWindows() && ex.HResult is 11 or 35);
    }

    internal sealed class JournalLeaseBusyException : IOException { }

    /// <summary>
    /// Immutable journal file metadata snapshot so callers (including <c>volatile</c>
    /// fields on lock-free read paths) observe timestamp, length, and observation time
    /// atomically as a single reference.
    /// </summary>
    internal sealed class JournalFileStamp
    {
        internal JournalFileStamp(DateTime lastWriteUtc, long length, long observedAtTicks = 0)
        {
            LastWriteUtc = lastWriteUtc;
            Length = length;
            ObservedAtTicks = observedAtTicks;
        }

        internal DateTime LastWriteUtc { get; }

        /// <summary>-1 when the journal file did not exist at observation time.</summary>
        internal long Length { get; }

        internal long ObservedAtTicks { get; }
    }
}
