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
        private const int WorkerCount = 2;
        private static readonly BlockingCollection<Action> Queue = new BlockingCollection<Action>();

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
        /// Matches cross-process file lease contention: Windows ERROR_SHARING_VIOLATION (32)
        /// / ERROR_LOCK_VIOLATION (33) and non-Windows flock EAGAIN/EWOULDBLOCK (11 / 35).
        /// </summary>
        internal static bool IsSharingViolation(IOException ex)
            => (ex.HResult & 0xffff) is 32 or 33
                || (!OperatingSystem.IsWindows() && ex.HResult is 11 or 35);
    }
}
