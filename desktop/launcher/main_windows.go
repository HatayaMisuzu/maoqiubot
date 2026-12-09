package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

var (
	kernel              = syscall.NewLazyDLL("kernel32.dll")
	createMutex         = kernel.NewProc("CreateMutexW")
	waitForSingleObject = kernel.NewProc("WaitForSingleObject")
	releaseMutex        = kernel.NewProc("ReleaseMutex")
	messageBox          = syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW")
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if len(os.Args) == 1 {
			caption, _ := syscall.UTF16PtrFromString("小毛球无法启动")
			message, _ := syscall.UTF16PtrFromString(err.Error())
			messageBox.Call(0, uintptr(unsafe.Pointer(message)), uintptr(unsafe.Pointer(caption)), 0x10)
		}
		os.Exit(1)
	}
}

func run() error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	root, err := filepath.EvalSymlinks(filepath.Dir(executable))
	if err != nil {
		return err
	}
	mutexID := sha256.Sum256([]byte(strings.ToLower(root)))
	mutexName := fmt.Sprintf(`Local\MaoQiu-%x`, mutexID[:16])
	timeout := uintptr(60000)
	supervising := len(os.Args) == 2 && os.Args[1] == "supervise"
	if supervising {
		mutexName += "-supervisor"
		timeout = 0
	}
	name, _ := syscall.UTF16PtrFromString(mutexName)
	handle, _, callErr := createMutex.Call(0, 0, uintptr(unsafe.Pointer(name)))
	if handle == 0 {
		return fmt.Errorf("无法打开启动锁: %w", callErr)
	}
	defer syscall.CloseHandle(syscall.Handle(handle))
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	result, _, _ := waitForSingleObject.Call(handle, timeout)
	if supervising && result == 258 { // WAIT_TIMEOUT: another supervisor owns this installation.
		return nil
	}
	if result != 0 && result != 0x80 {
		return errors.New("另一个毛球操作尚未结束，请稍后重试")
	}
	defer releaseMutex.Call(handle)

	manager := filepath.Join(root, "runtime", "launcher.cjs")
	command := exec.Command(filepath.Join(root, "runtime", "node.exe"), append([]string{manager, root}, os.Args[1:]...)...)
	command.Dir = root
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000} // CREATE_NO_WINDOW
	command.Stdout = os.Stdout
	if supervising {
		command.Stderr = os.Stderr
		return command.Run()
	}
	var diagnostics strings.Builder
	command.Stderr = &diagnostics
	if err := command.Run(); err != nil {
		if detail := strings.TrimSpace(diagnostics.String()); detail != "" {
			return errors.New(detail)
		}
		return fmt.Errorf("无法运行安装目录中的 Node 启动组件: %w", err)
	}
	return nil
}
